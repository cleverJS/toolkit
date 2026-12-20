import {
  AdapterType,
  Condition,
  ConditionAdapterRegistry,
  ConditionBuilder,
  KyselyConditionAdapter,
  MikroOrmConditionAdapter,
} from '@cleverjs/condition-builder'
import { BaseEntity, EntitySchema, LoggerNamespace, MikroORM, Ref, RequestContext } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import { PassThrough, Readable } from 'stream'

import { MikroIdentityMapper } from '../../../src'
import { IMikroBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'

export type TDatabase = 'postgresql' | 'mssql'

export class ParentEntity extends BaseEntity {
  declare public id: number
}

export class ItemEntity extends BaseEntity {
  declare public id: number
  declare public code: string
  declare public parent?: Ref<ParentEntity> | null
  declare public qty?: number | null
}

export interface IItem {
  id: number
  code: string
  parent?: Ref<ParentEntity> | null
  qty?: number | null
}

export type TNewItem = Omit<IItem, 'id'>

const ParentSchema = new EntitySchema<ParentEntity>({
  class: ParentEntity,
  tableName: 'ro_parents',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: false },
  },
})

const ItemSchema = new EntitySchema<ItemEntity>({
  class: ItemEntity,
  tableName: 'ro_items',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    code: { type: 'string', length: 10, unique: true },
    parent: { kind: 'm:1', entity: () => ParentEntity, ref: true, nullable: true },
    qty: { type: 'integer', nullable: true },
  },
})

export interface IParent {
  id: number
}

export interface ILedger {
  database: TDatabase
  orm: MikroORM
  conditionRegistry: ConditionAdapterRegistry
  scope: MikroConnectionScope
  items: MikroRepository<ItemEntity, IItem, 'id'>
  parents: MikroRepository<ParentEntity, IParent, 'id'>
  sent: string[]
}

export function isSqlServerConfigured(): boolean {
  return process.env.MSSQL_HOST !== undefined && process.env.MSSQL_HOST !== ''
}

async function initOrm(database: TDatabase, sent: string[], driverOptions: Record<string, unknown>): Promise<MikroORM> {
  const common = {
    entities: [ParentSchema, ItemSchema],
    debug: ['query', 'query-params'] as LoggerNamespace[],
    colors: false,
    logger: (message: string) => sent.push(message),
    driverOptions,
  }
  if (database === 'mssql') {
    return MsSqlMikroORM.init({
      ...common,
      dbName: process.env.MSSQL_DB || 'test_db',
      host: process.env.MSSQL_HOST,
      port: parseInt(process.env.MSSQL_PORT || '1433'),
      user: process.env.MSSQL_USER || 'sa',
      password: process.env.MSSQL_PASSWORD,
    })
  }
  return PostgreSqlMikroORM.init({
    ...common,
    dbName: process.env.POSTGRES_DB || 'test_db',
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5433'),
    user: process.env.POSTGRES_USER || 'test_db',
    password: process.env.POSTGRES_PASSWORD || 'test_db',
  })
}

export async function connectLedger(database: TDatabase, driverOptions: Record<string, unknown> = {}): Promise<ILedger> {
  const sent: string[] = []
  const orm = await initOrm(database, sent, driverOptions)

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter())
  conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter())

  const scope = new MikroConnectionScope(orm.em)
  const items = new MikroRepository<ItemEntity, IItem, 'id'>(scope, new MikroIdentityMapper<IItem, ItemEntity>(ItemEntity), {
    entityClass: ItemEntity,
    conditionRegistry,
  })
  const parents = new MikroRepository<ParentEntity, IParent, 'id'>(scope, new MikroIdentityMapper<IParent, ParentEntity>(ParentEntity), {
    entityClass: ParentEntity,
    conditionRegistry,
  })

  return { database, orm, conditionRegistry, scope, items, parents, sent }
}

export async function openLedger(database: TDatabase): Promise<ILedger> {
  const ledger = await connectLedger(database)
  await ledger.orm.schema.drop()
  await ledger.orm.schema.create()
  return ledger
}

export function itemsThrough(ledger: ILedger, bulkInsertStrategy: IMikroBulkInsertStrategy): MikroRepository<ItemEntity, IItem, 'id'> {
  return new MikroRepository<ItemEntity, IItem, 'id'>(ledger.scope, new MikroIdentityMapper<IItem, ItemEntity>(ItemEntity), {
    entityClass: ItemEntity,
    conditionRegistry: ledger.conditionRegistry,
    bulkInsertStrategy,
  })
}

export async function closeLedger(ledger: ILedger): Promise<void> {
  await ledger.orm.schema.drop()
  await ledger.orm.close(true)
}

export async function seedLedger(ledger: ILedger): Promise<void> {
  const connection = ledger.orm.em.getConnection()
  await connection.execute('delete from ro_items')
  await connection.execute('delete from ro_parents')
  await connection.execute('insert into ro_parents (id) values (1)')
  await connection.execute("insert into ro_items (code) values ('dup')")
  ledger.sent.length = 0
}

export async function committedCodes(ledger: ILedger): Promise<string[]> {
  const rows = (await ledger.orm.em.getConnection().execute("select code from ro_items where code <> 'dup' order by code")) as { code: string }[]
  return rows.map((row) => row.code)
}

export async function committedParentIds(ledger: ILedger): Promise<number[]> {
  const rows = (await ledger.orm.em.getConnection().execute('select id from ro_parents order by id')) as { id: number }[]
  return rows.map((row) => row.id)
}

export function statementsWith(ledger: ILedger, value: string): string[] {
  return ledger.sent.filter((message) => message.includes(`'${value}'`))
}

export async function settledWithin<T>(milliseconds: number, pending: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${milliseconds} ms`)), milliseconds)
  })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function lockParentRow(ledger: ILedger, id: number): Promise<{ release: () => Promise<void> }> {
  const em = ledger.orm.em.fork()
  await em.begin()
  const lock =
    ledger.database === 'mssql'
      ? `select id from ro_parents with (updlock, holdlock) where id = ${id}`
      : `select id from ro_parents where id = ${id} for update`
  await em.getConnection().execute(lock, [], 'all', em.getTransactionContext())
  return { release: () => em.rollback() }
}

export function where(fields: Record<string, string | number>): Condition {
  return ConditionBuilder.create(fields).build()
}

export function itemsStream(rows: TNewItem[]): PassThrough & AsyncIterable<IItem> {
  const stream = new PassThrough({ objectMode: true })
  for (const row of rows) {
    stream.write(row)
  }
  stream.end()
  return stream as PassThrough & AsyncIterable<IItem>
}

function* rowsThenFailing(count: number, failure: Error): Generator<TNewItem> {
  for (let row = 1; row <= count; row++) {
    yield { code: `b${row}` }
  }
  throw failure
}

export function itemsStreamFailingAfter(count: number, failure: Error): PassThrough & AsyncIterable<IItem> {
  return Readable.from(rowsThenFailing(count, failure)) as unknown as PassThrough & AsyncIterable<IItem>
}

export async function rowsInTransaction(ledger: ILedger): Promise<number> {
  const em = ledger.scope.getConnection()
  const rows = (await em.getConnection().execute('select count(*) as n from ro_items', [], 'all', em.getTransactionContext())) as { n: unknown }[]
  return Number(rows[0]?.n)
}

export function numberedItems(prefix: string, count: number): TNewItem[] {
  return Array.from({ length: count }, (_value, index) => ({ code: `${prefix}${index}` }))
}

export async function firstRowOf<T>(stream: AsyncIterable<T>): Promise<T | undefined> {
  for await (const row of stream) {
    return row
  }
  return undefined
}

export async function forEachRow<T>(stream: AsyncIterable<T>, visit: (row: T) => Promise<unknown>): Promise<void> {
  for await (const row of stream) {
    await visit(row)
  }
}

export async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const rows: unknown[] = []
  for await (const row of stream) {
    rows.push(row)
  }
  return rows
}

export async function inRequest<T>(ledger: ILedger, fn: () => Promise<T>): Promise<T> {
  return RequestContext.create(ledger.orm.em, fn)
}

export async function outcomeOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending
    return 'ok'
  } catch (error) {
    return error instanceof Error ? error.name : typeof error
  }
}

export async function caught(pending: Promise<unknown>): Promise<void> {
  await outcomeOf(pending)
}

export async function rejectionOf(pending: Promise<unknown>): Promise<Error> {
  try {
    await pending
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}
