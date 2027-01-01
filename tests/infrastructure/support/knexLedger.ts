import { AdapterType, ConditionAdapterRegistry, KnexConditionAdapter } from '@cleverjs/condition-builder'
import knex, { Knex } from 'knex'

import { IBulkInsertStrategy, IdentityMapper } from '../../../src'
import { KnexConnectionScope, KnexRepository } from '../../../src/knex'

import { createRowsViewSql, dialectOf } from './calls'

export type TDatabase = 'postgresql' | 'mssql'

export interface IKnexItem {
  id: number
  code: string
  parent_id?: number | null
  qty?: number | null
}

export type TNewKnexItem = Omit<IKnexItem, 'id'>

export interface IKnexParent {
  id: number
}

export interface IViewRow {
  id: number
  x: number
}

export interface IStatement {
  sql: string
  bindings: unknown[]
}

export interface IKnexLedger {
  database: TDatabase
  db: Knex
  conditionRegistry: ConditionAdapterRegistry
  scope: KnexConnectionScope
  items: KnexRepository<IKnexItem, IKnexItem, 'id'>
  parents: KnexRepository<IKnexParent, IKnexParent, 'id'>
  sent: IStatement[]
}

export function connectionConfig(
  database: TDatabase,
  mssqlOptions: Record<string, unknown> = {},
  poolSize = 1,
  postgresOptions: Record<string, unknown> = {}
): Knex.Config {
  if (database === 'mssql') {
    return {
      client: 'mssql',
      connection: {
        host: process.env.MSSQL_HOST,
        port: parseInt(process.env.MSSQL_PORT || '1433'),
        user: process.env.MSSQL_USER || 'sa',
        password: process.env.MSSQL_PASSWORD,
        database: process.env.MSSQL_DB || 'test_db',
        options: { trustServerCertificate: true, ...mssqlOptions },
      },
      pool: { min: 0, max: poolSize },
    } as Knex.Config
  }
  return {
    client: 'pg',
    connection: {
      host: process.env.POSTGRES_HOST || '127.0.0.1',
      port: parseInt(process.env.POSTGRES_PORT || '5433'),
      user: process.env.POSTGRES_USER || 'test_db',
      password: process.env.POSTGRES_PASSWORD || 'test_db',
      database: process.env.POSTGRES_DB || 'test_db',
      ...postgresOptions,
    },
    pool: { min: 0, max: poolSize },
  }
}

export function connectKnexLedger(
  database: TDatabase,
  mssqlOptions: Record<string, unknown> = {},
  poolSize = 4,
  postgresOptions: Record<string, unknown> = {}
): IKnexLedger {
  const sent: IStatement[] = []
  const db = knex(connectionConfig(database, mssqlOptions, poolSize, postgresOptions))
  db.on('query', (query: { sql: string; bindings?: unknown[] }) => sent.push({ sql: query.sql, bindings: query.bindings ?? [] }))

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect: dialectOf(database) }))

  const scope = new KnexConnectionScope(db)
  const items = new KnexRepository<IKnexItem, IKnexItem, 'id'>(scope, new IdentityMapper<IKnexItem>(), {
    table: 'kro_items',
    primary: ['id'],
    conditionRegistry,
  })
  const parents = new KnexRepository<IKnexParent, IKnexParent, 'id'>(scope, new IdentityMapper<IKnexParent>(), {
    table: 'kro_parents',
    primary: ['id'],
    conditionRegistry,
  })

  return { database, db, conditionRegistry, scope, items, parents, sent }
}

async function dropTables(db: Knex): Promise<void> {
  await db.schema.dropTableIfExists('kro_items')
  await db.schema.dropTableIfExists('kro_parents')
}

export async function openKnexLedger(database: TDatabase): Promise<IKnexLedger> {
  const ledger = connectKnexLedger(database)
  await dropTables(ledger.db)
  await ledger.db.schema.createTable('kro_parents', (table) => {
    table.integer('id').primary()
  })
  await ledger.db.schema.createTable('kro_items', (table) => {
    table.increments('id').primary()
    table.string('code', 10).notNullable().unique()
    table.integer('parent_id').nullable().references('id').inTable('kro_parents')
    table.integer('qty').nullable()
  })
  return ledger
}

export async function closeKnexLedger(ledger: IKnexLedger): Promise<void> {
  await dropTables(ledger.db)
  await ledger.db.destroy()
}

export async function seedKnexLedger(ledger: IKnexLedger): Promise<void> {
  await ledger.db('kro_items').delete()
  await ledger.db('kro_parents').delete()
  await ledger.db('kro_parents').insert({ id: 1 })
  await ledger.db('kro_items').insert({ code: 'dup' })
  ledger.sent.length = 0
}

export function itemsThrough(ledger: IKnexLedger, bulkInsertStrategy: IBulkInsertStrategy<Knex>): KnexRepository<IKnexItem, IKnexItem, 'id'> {
  return new KnexRepository<IKnexItem, IKnexItem, 'id'>(ledger.scope, new IdentityMapper<IKnexItem>(), {
    table: 'kro_items',
    primary: ['id'],
    conditionRegistry: ledger.conditionRegistry,
    bulkInsertStrategy,
  })
}

export function itemsKeyedBy(ledger: IKnexLedger, primary: string[]): KnexRepository<IKnexItem, IKnexItem, 'id'> {
  return new KnexRepository<IKnexItem, IKnexItem, 'id'>(ledger.scope, new IdentityMapper<IKnexItem>(), {
    table: 'kro_items',
    primary,
    conditionRegistry: ledger.conditionRegistry,
  })
}

export async function withRowsView<T>(
  ledger: IKnexLedger,
  value: string,
  use: (rows: KnexRepository<IViewRow, IViewRow, 'id'>) => Promise<T>,
  count = 1000
): Promise<T> {
  await ledger.db.raw(createRowsViewSql(ledger.database, 'kro_view_rows', value, count))
  try {
    return await use(
      new KnexRepository<IViewRow, IViewRow, 'id'>(ledger.scope, new IdentityMapper<IViewRow>(), {
        table: 'kro_view_rows',
        primary: ['id'],
        conditionRegistry: ledger.conditionRegistry,
      })
    )
  } finally {
    await ledger.db.raw('drop view if exists kro_view_rows')
  }
}

export async function committedCodes(ledger: IKnexLedger): Promise<string[]> {
  const rows = (await ledger.db('kro_items').select('code').whereNot('code', 'dup').orderBy('code')) as { code: string }[]
  return rows.map((row) => row.code)
}

export async function rowsInTransaction(ledger: IKnexLedger): Promise<number> {
  const row = (await ledger.scope.getConnection()('kro_items').count('* as n').first()) as { n: unknown }
  return Number(row.n)
}

export function statementsWith(ledger: IKnexLedger, value: string): IStatement[] {
  return ledger.sent.filter((statement) => statement.bindings.includes(value))
}

export async function lockParentsTable(ledger: IKnexLedger): Promise<{ release: () => Promise<void> }> {
  const blocker = await ledger.db.transaction()
  await blocker.raw('select * from kro_parents with (tablockx, holdlock)')
  return {
    release: async () => {
      await blocker.rollback()
    },
  }
}
