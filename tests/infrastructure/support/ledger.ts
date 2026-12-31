import { AdapterType, ConditionAdapterRegistry, KyselyConditionAdapter, MikroOrmConditionAdapter } from '@cleverjs/condition-builder'
import { BaseEntity, EntitySchema, LoggerNamespace, MikroORM, Ref, RequestContext } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import type { Pool } from 'pg'
import type { Connection } from 'tedious'

import { MikroIdentityMapper } from '../../../src'
import { IMikroBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'

import { createRowsViewSql, dialectOf } from './calls'
import { recordPostgresSql, recordSqlServerSql } from './sentSql'

export {
  caught,
  drain,
  failingRowOn,
  firstRowOf,
  firstRowsOf,
  forEachRow,
  isSqlServerConfigured,
  itemsStream,
  itemsStreamFailingAfter,
  noFailingRow,
  numberedItems,
  outcomeOf,
  rejectionOf,
  settledWithin,
  sleep,
  where,
} from './calls'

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

export class ViewRowEntity extends BaseEntity {
  declare public id: number
  declare public x: number
}

export interface IViewRow {
  id: number
  x: number
}

const ViewRowSchema = new EntitySchema<ViewRowEntity>({
  class: ViewRowEntity,
  tableName: 'ro_view_rows',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: false },
    x: { type: 'integer' },
  },
})

export interface ILedger {
  database: TDatabase
  orm: MikroORM
  conditionRegistry: ConditionAdapterRegistry
  scope: MikroConnectionScope
  items: MikroRepository<ItemEntity, IItem, 'id'>
  parents: MikroRepository<ParentEntity, IParent, 'id'>
  sent: string[]
  sqlTexts: string[]
}

async function initOrm(
  database: TDatabase,
  { sent, sqlTexts }: Pick<ILedger, 'sent' | 'sqlTexts'>,
  driverOptions: Record<string, unknown>,
  entities: EntitySchema<any>[],
  poolSize: number
): Promise<MikroORM> {
  const common = {
    entities: [ParentSchema, ItemSchema, ...entities],
    pool: { min: 0, max: poolSize },
    debug: ['query', 'query-params'] as LoggerNamespace[],
    colors: false,
    logger: (message: string) => sent.push(message),
  }
  if (database === 'mssql') {
    return MsSqlMikroORM.init({
      ...common,
      driverOptions,
      onCreateConnection: (connection) => Promise.resolve(recordSqlServerSql(connection as Connection, sqlTexts)),
      dbName: process.env.MSSQL_DB || 'test_db',
      host: process.env.MSSQL_HOST,
      port: parseInt(process.env.MSSQL_PORT || '1433'),
      user: process.env.MSSQL_USER || 'sa',
      password: process.env.MSSQL_PASSWORD,
    })
  }
  return PostgreSqlMikroORM.init({
    ...common,
    driverOptions: { ...driverOptions, onPoolCreated: (pool: Pool) => recordPostgresSql(pool, sqlTexts) },
    dbName: process.env.POSTGRES_DB || 'test_db',
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5433'),
    user: process.env.POSTGRES_USER || 'test_db',
    password: process.env.POSTGRES_PASSWORD || 'test_db',
  })
}

export async function connectLedger(
  database: TDatabase,
  driverOptions: Record<string, unknown> = {},
  entities: EntitySchema<any>[] = [],
  poolSize = 10
): Promise<ILedger> {
  const sent: string[] = []
  const sqlTexts: string[] = []
  const orm = await initOrm(database, { sent, sqlTexts }, driverOptions, entities, poolSize)

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: dialectOf(database) }))
  conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter({ dialect: dialectOf(database) }))

  const scope = new MikroConnectionScope(orm.em)
  const items = new MikroRepository<ItemEntity, IItem, 'id'>(scope, new MikroIdentityMapper<IItem, ItemEntity>(ItemEntity), {
    entityClass: ItemEntity,
    conditionRegistry,
  })
  const parents = new MikroRepository<ParentEntity, IParent, 'id'>(scope, new MikroIdentityMapper<IParent, ParentEntity>(ParentEntity), {
    entityClass: ParentEntity,
    conditionRegistry,
  })

  return { database, orm, conditionRegistry, scope, items, parents, sent, sqlTexts }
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
  ledger.sqlTexts.length = 0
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

export async function rowsInTransaction(ledger: ILedger): Promise<number> {
  const em = ledger.scope.getConnection()
  const rows = (await em.getConnection().execute('select count(*) as n from ro_items', [], 'all', em.getTransactionContext())) as { n: unknown }[]
  return Number(rows[0]?.n)
}

export async function withRowsView<T>(
  ledger: ILedger,
  value: string,
  use: (viewLedger: ILedger, rows: MikroRepository<ViewRowEntity, IViewRow, 'id'>) => Promise<T>,
  count = 1000
): Promise<T> {
  const connection = ledger.orm.em.getConnection()
  await connection.execute(createRowsViewSql(ledger.database, 'ro_view_rows', value, count))
  const viewLedger = await connectLedger(ledger.database, {}, [ViewRowSchema])
  try {
    const rows = new MikroRepository<ViewRowEntity, IViewRow, 'id'>(
      viewLedger.scope,
      new MikroIdentityMapper<IViewRow, ViewRowEntity>(ViewRowEntity),
      {
        entityClass: ViewRowEntity,
        conditionRegistry: viewLedger.conditionRegistry,
      }
    )
    return await use(viewLedger, rows)
  } finally {
    await viewLedger.orm.close(true)
    await connection.execute('drop view if exists ro_view_rows')
  }
}

export async function inRequest<T>(ledger: ILedger, fn: () => Promise<T>): Promise<T> {
  return RequestContext.create(ledger.orm.em, fn)
}
