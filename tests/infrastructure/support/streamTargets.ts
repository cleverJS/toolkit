import {
  AdapterType,
  Condition,
  ConditionAdapterRegistry,
  ConditionBuilder,
  KnexConditionAdapter,
  KyselyConditionAdapter,
  MikroOrmConditionAdapter,
} from '@cleverjs/condition-builder'
import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { Kysely, sql } from 'kysely'
import { EventEmitter } from 'node:events'
import { Readable, Writable } from 'node:stream'
import { Client, Pool, PoolClient } from 'pg'
import type { Connection } from 'tedious'

import {
  IBulkInsertStrategy,
  IConnectionScope,
  IdentityMapper,
  IRepository,
  IRepositoryHooks,
  ITransactionLock,
  TransactionOptions,
} from '../../../src'
import { FallbackBulkInsertStrategy, KnexConnectionScope, KnexRepository } from '../../../src/knex'
import { allowBulkLoad, IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'

import { caught, dialectOf, isSqlServerConfigured, settledWithin } from './calls'
import { connectionConfig, TDatabase } from './knexLedger'
import { endSessions, runningRequestsSql } from './mssqlSessions'
import { recordPostgresClientSql, recordSqlServerSql } from './sentSql'
import { firstColumnOf, openTediousConnection } from './tediousConnection'

export type TLibrary = 'MikroORM' | 'Knex'
export type TTarget = [library: TLibrary, database: TDatabase]

export const ROWS = 200_000
export const FAILING_ROW = 5000
export const ANSWER_MS = 4000
const DEAD_CONNECTION_MS = 300

export interface IRow {
  id: number
  filler?: string
}

export interface INote {
  id: number
  text: string
  extra?: string | null
}

export type TRows = Readable & AsyncIterable<IRow>

export interface IRead {
  from?: 'ss_rows' | 'ss_failing'
  first?: number
  last?: number
  idleMs?: number
}

export interface IServer {
  firstColumn: (statement: string) => Promise<unknown[]>
  openWork: (program: string) => Promise<number>
  runningRequests: (program: string) => Promise<number>
  pagesRead: (target: IStreamTarget) => Promise<number>
  endSessions: (program: string) => Promise<void>
  close: () => Promise<void>
}

export interface IStreamScope extends IConnectionScope, ITransactionLock {
  stream(query: unknown, options?: { idleMs?: number }): Promise<TRows>
  transaction<T>(fn: () => Promise<T>, options?: TransactionOptions): Promise<T>
}

export interface INotes extends IRepository<INote, 'id'> {
  bulkInsert(rows: Readable & AsyncIterable<INote>, options?: { idleMs?: number }): Promise<number>
}

export interface IStreamTarget {
  library: TLibrary
  database: TDatabase
  program: string
  scope: IStreamScope
  repositories: Record<'ss_rows' | 'ss_failing', IRepository<IRow, 'id'>>
  notes: INotes
  connections: EventEmitter[]
  select: (read?: IRead) => unknown
  selectSlow: () => unknown
  raw: (text: string) => unknown
  execute: (text: string) => Promise<Record<string, unknown>[]>
  close: () => Promise<void>
}

export interface ITargetOptions {
  poolSize?: number
  driver?: Record<string, unknown>
  knex?: Partial<Knex.Config>
  acquireTimeoutMillis?: number
}

export const targets: TTarget[] = [
  ['MikroORM', 'postgresql'],
  ['Knex', 'postgresql'],
  ...(isSqlServerConfigured()
    ? ([
        ['MikroORM', 'mssql'],
        ['Knex', 'mssql'],
      ] as TTarget[])
    : []),
]

export const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

export type TWay = 'scope.stream()' | 'repository.stream()'

export const ways: Record<TWay, (target: IStreamTarget, read?: IRead) => Promise<TRows>> = {
  'scope.stream()': (target, read) => target.scope.stream(target.select(read), limitOf(read)),
  'repository.stream()': async (target, read) =>
    target.repositories[read?.from ?? 'ss_rows'].stream<IRow>({ condition: rangeOf(read), sort: { id: 'asc' } }, limitOf(read)),
}

export const wayNames = Object.keys(ways) as TWay[]

function limitOf({ idleMs }: IRead = {}): { idleMs: number } | undefined {
  return idleMs === undefined ? undefined : { idleMs }
}

function rangeOf({ first = 1, last = ROWS }: IRead = {}): Condition {
  return ConditionBuilder.create()
    .where({ id: { $gte: first, $lte: last } })
    .build()
}

class RowEntity extends BaseEntity {
  declare public id: number
  declare public filler: string
}
class FailingEntity extends BaseEntity {
  declare public id: number
  declare public quotient: number
}
class NoteEntity extends BaseEntity {
  declare public id: number
  declare public text: string
  declare public extra?: string | null
}

const schemas = [
  new EntitySchema<RowEntity>({
    class: RowEntity,
    tableName: 'ss_rows',
    properties: { id: { type: 'integer', primary: true, autoincrement: false }, filler: { type: 'string', length: 100 } },
  }),
  new EntitySchema<FailingEntity>({
    class: FailingEntity,
    tableName: 'ss_failing',
    properties: { id: { type: 'integer', primary: true, autoincrement: false }, quotient: { type: 'integer', fieldName: 'x' } },
  }),
  new EntitySchema<NoteEntity>({
    class: NoteEntity,
    tableName: 'ss_notes',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      text: { type: 'string', length: 60, unique: true },
      extra: { type: 'string', length: 20, nullable: true },
    },
  }),
]

interface ILogin {
  host: string
  port: number
  user: string
  password: string
  database: string
}

function loginOf(database: TDatabase): ILogin {
  const { host, port, user, password, database: name } = connectionConfig(database).connection as ILogin
  return { host, port, user, password, database: name }
}

const slowColumns: Record<TDatabase, string> = {
  postgresql: "ss_slow(id) as slow, repeat('x', 7000) as wide",
  mssql: "dbo.ss_slow(id) as slow, replicate('x', 7000) as wide",
}
const slowFunction: Record<TDatabase, string> = {
  postgresql: "create function ss_slow(n int) returns int language sql volatile as 'select n from pg_sleep(0.05)'",
  mssql: 'create function ss_slow(@n int) returns int as begin declare @i int = 0; while @i < 200000 set @i += 1; return @n end',
}

export function registry(database: TDatabase): ConditionAdapterRegistry {
  const conditionRegistry = new ConditionAdapterRegistry()
  const dialect = dialectOf(database)
  conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect }))
  conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect }))
  conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter({ dialect }))
  return conditionRegistry
}

function overKnex(database: TDatabase, program: string, { poolSize, driver, knex: extra }: ITargetOptions): IStreamTarget {
  const connections: EventEmitter[] = []
  const config = connectionConfig(database, { appName: program, ...driver }, poolSize, { application_name: program, ...driver })
  const afterCreate = (connection: EventEmitter, done: (error: null, connection: EventEmitter) => void): void => {
    connections.push(connection)
    done(null, connection)
  }
  const pool = { ...config.pool, afterCreate, destroyTimeoutMillis: DEAD_CONNECTION_MS }
  const db = knex({ ...config, log: { warn: () => undefined }, ...extra, pool })
  const scope = new KnexConnectionScope(db)
  const repository = <T extends { id: number }>(table: string): IRepository<T, 'id'> =>
    new KnexRepository<T, T, 'id'>(scope, new IdentityMapper<T>(), { table, primary: ['id'], conditionRegistry: registry(database) })

  return {
    library: 'Knex',
    database,
    program,
    scope: scope,
    repositories: { ss_rows: repository('ss_rows'), ss_failing: repository('ss_failing') },
    notes: new KnexRepository<INote, INote, 'id'>(scope, new IdentityMapper<INote>(), {
      table: 'ss_notes',
      primary: ['id'],
      conditionRegistry: registry(database),
    }),
    connections,
    select: ({ from = 'ss_rows', first = 1, last = ROWS } = {}) =>
      scope.getConnection()(from).select('*').where('id', '>=', first).where('id', '<=', last).orderBy('id'),
    selectSlow: () => {
      const connection = scope.getConnection()
      return connection('ss_rows').select('id', connection.raw(slowColumns[database])).orderBy('id')
    },
    raw: (text) => scope.getConnection().raw(text),
    execute: async (text) => {
      const result = await scope.getConnection().raw<Record<string, unknown>[] | { rows: Record<string, unknown>[] }>(text)
      return Array.isArray(result) ? result : result.rows
    },
    close: () => caught(settledWithin(ANSWER_MS, db.destroy())),
  }
}

export function knexNotes(
  { scope, database }: IStreamTarget,
  table = 'ss_notes',
  bulkInsertStrategy?: IBulkInsertStrategy<Knex>,
  hooks?: IRepositoryHooks<INote>
): KnexRepository<INote, INote, 'id'> {
  const config = { table, primary: ['id'], conditionRegistry: registry(database), bulkInsertStrategy, hooks }
  return new KnexRepository<INote, INote, 'id'>(scope as IConnectionScope<Knex>, new IdentityMapper<INote>(), config)
}

export function notesInBatches(target: IStreamTarget, batchSize = 100): INotes {
  return target.library === 'Knex'
    ? knexNotes(target, 'ss_notes', new FallbackBulkInsertStrategy(batchSize))
    : mikroNotes(target, new KyselyChunkedBulkInsertStrategy(batchSize))
}

export function mikroNotes(
  { scope, database }: IStreamTarget,
  bulkInsertStrategy?: IMikroBulkInsertStrategy,
  hooks?: IRepositoryHooks<INote>
): INotes {
  const config = { entityClass: NoteEntity, conditionRegistry: registry(database), bulkInsertStrategy, hooks }
  return new MikroRepository<BaseEntity, INote, 'id'>(scope as unknown as MikroConnectionScope, new IdentityMapper<INote>() as never, config)
}

function initOrm(database: TDatabase, program: string, connections: EventEmitter[], options: ITargetOptions): Promise<MikroORM> {
  const { poolSize = 1, driver = {}, acquireTimeoutMillis } = options
  const { database: dbName, ...login } = loginOf(database)
  const pool = { min: 0, max: poolSize, ...(acquireTimeoutMillis && { acquireTimeoutMillis }) }
  const common = { entities: schemas, ...login, dbName, pool, allowGlobalContext: true, logger: () => undefined }
  if (database === 'postgresql') {
    return PostgreSqlMikroORM.init({
      ...common,
      driverOptions: {
        application_name: program,
        ...driver,
        onPoolCreated: (pool: Pool) => pool.on('connect', (client: PoolClient) => connections.push(client)),
      },
    })
  }
  return MsSqlMikroORM.init({
    ...common,
    driverOptions: { options: { appName: program, trustServerCertificate: true, ...driver } },
    onCreateConnection: (connection) => {
      connections.push(connection as EventEmitter)
      return allowBulkLoad(connection)
    },
  })
}

export type TAnyKysely = Kysely<any>

export function kyselyOf(scope: IConnectionScope, options?: object): TAnyKysely {
  return (scope.getConnection() as { getKysely(options?: object): TAnyKysely }).getKysely(options)
}

async function overMikro(database: TDatabase, program: string, options: ITargetOptions): Promise<IStreamTarget> {
  const connections: EventEmitter[] = []
  const orm = await initOrm(database, program, connections, options)
  const scope = new MikroConnectionScope(orm.em)
  const repository = <T extends { id: number }>(entityClass: new () => BaseEntity): IRepository<T, 'id'> =>
    new MikroRepository<BaseEntity, T, 'id'>(scope, new IdentityMapper<T>() as never, { entityClass, conditionRegistry: registry(database) })

  return {
    library: 'MikroORM',
    database,
    program,
    scope: scope as unknown as IStreamScope,
    repositories: { ss_rows: repository(RowEntity), ss_failing: repository(FailingEntity) },
    notes: new MikroRepository<BaseEntity, INote, 'id'>(scope, new IdentityMapper<INote>() as never, {
      entityClass: NoteEntity,
      conditionRegistry: registry(database),
    }),
    connections,
    select: ({ from = 'ss_rows', first = 1, last = ROWS } = {}) =>
      kyselyOf(scope).selectFrom(from).selectAll().where('id', '>=', first).where('id', '<=', last).orderBy('id'),
    selectSlow: () => sql.raw(`select id, ${slowColumns[database]} from ss_rows order by id`),
    raw: (text) => sql.raw(text),
    execute: async (text) => (await sql.raw<Record<string, unknown>>(text).execute(kyselyOf(scope))).rows,
    close: () => caught(settledWithin(ANSWER_MS, orm.close(true))),
  }
}

let opened = 0

export async function openTarget([library, database]: TTarget, options: ITargetOptions = {}): Promise<IStreamTarget> {
  const program = `scope-stream-${process.pid}-${++opened}`
  return library === 'Knex' ? overKnex(database, program, options) : overMikro(database, program, options)
}

const postgresWork = (program: string): string =>
  `select count(*) from pg_stat_activity where application_name = '${program}' and (xact_start is not null or state <> 'idle')`

const mssqlWork = (program: string): string => `
  select (select isnull(sum(open_transaction_count), 0) from sys.dm_exec_sessions where program_name = '${program}')
    + (select count(*) from sys.dm_exec_requests r join sys.dm_exec_sessions s on s.session_id = r.session_id where s.program_name = '${program}')
    + (select count(*) from sys.dm_exec_cursors(0) c join sys.dm_exec_sessions s on s.session_id = c.session_id where s.program_name = '${program}')`

async function openPostgresServer(): Promise<IServer> {
  const client = new Client(loginOf('postgresql'))
  await client.connect()
  const firstColumn = async (statement: string): Promise<unknown[]> => {
    const { rows } = await client.query<Record<string, unknown>>(statement)
    return rows.map((row) => Object.values(row)[0])
  }
  return {
    firstColumn,
    openWork: async (program) => Number((await firstColumn(postgresWork(program)))[0]),
    runningRequests: async (program) =>
      Number((await firstColumn(`select count(*) from pg_stat_activity where application_name = '${program}' and state = 'active'`))[0]),
    pagesRead: async (target) => {
      await target.execute('select pg_stat_force_next_flush()')
      await target.execute('select 1 as one')
      const [pages] = await firstColumn(
        "select heap_blks_read + heap_blks_hit + coalesce(idx_blks_read + idx_blks_hit, 0) from pg_statio_user_tables where relname = 'ss_rows'"
      )
      return Number(pages)
    },
    endSessions: async (program) => {
      await firstColumn(`select pg_terminate_backend(pid) from pg_stat_activity where application_name = '${program}'`)
    },
    close: () => client.end(),
  }
}

async function openSqlServer(): Promise<IServer> {
  const connection = await openTediousConnection()
  let last: Promise<unknown> = Promise.resolve()
  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const result = last.then(work, work)
    last = caught(result)
    return result
  }
  const firstColumn = (statement: string): Promise<unknown[]> => oneAtATime(() => firstColumnOf(connection, statement))
  return {
    firstColumn,
    openWork: async (program) => (await firstColumn(mssqlWork(program)))[0] as number,
    runningRequests: async (program) => (await firstColumn(runningRequestsSql(program))).length,
    pagesRead: async ({ program }) =>
      Number((await firstColumn(`select sum(logical_reads) from sys.dm_exec_sessions where program_name = '${program}'`))[0]),
    endSessions: (program) => oneAtATime(() => endSessions(connection, program)),
    close: () => Promise.resolve(connection.close()),
  }
}

export function openServer(database: TDatabase): Promise<IServer> {
  return database === 'postgresql' ? openPostgresServer() : openSqlServer()
}

const fillRows: Record<TDatabase, string> = {
  postgresql: `insert into ss_rows select n, repeat('x', 100) from generate_series(1, ${ROWS}) n`,
  mssql: `insert into ss_rows select top (${ROWS}) row_number() over (order by (select 1)), replicate('x', 100) from sys.all_columns a cross join sys.all_columns b`,
}
const noteId: Record<TDatabase, string> = { postgresql: 'serial', mssql: 'int identity' }

export async function dropStreamTables(server: IServer): Promise<void> {
  await server.firstColumn('drop function if exists ss_slow')
  await server.firstColumn('drop view if exists ss_failing')
  await server.firstColumn('drop table if exists ss_rows')
  await server.firstColumn('drop table if exists ss_notes')
}

export async function createStreamTables(server: IServer, database: TDatabase): Promise<void> {
  await dropStreamTables(server)
  await server.firstColumn('create table ss_rows (id int primary key, filler varchar(100) not null)')
  await server.firstColumn(fillRows[database])
  await server.firstColumn(
    `create table ss_notes (id ${noteId[database]} primary key, text varchar(60) not null unique, extra varchar(20) default 'left out')`
  )
  await server.firstColumn(`create view ss_failing as select id, 1 / (id - ${FAILING_ROW}) as x from ss_rows`)
  await server.firstColumn(slowFunction[database])
  if (database === 'postgresql') {
    await server.firstColumn('analyze ss_rows')
  }
}

export function sentThrough({ database, connections }: IStreamTarget): string[] {
  const texts: string[] = []
  if (database === 'postgresql') {
    recordPostgresClientSql(connections[0] as PoolClient, texts)
  } else {
    recordSqlServerSql(connections[0] as Connection, texts)
  }
  return texts
}

export function slowly(milliseconds: number, take: (row: IRow) => unknown = () => undefined): Writable {
  return new Writable({
    objectMode: true,
    highWaterMark: 1,
    write: (row: IRow, _encoding, done) => {
      take(row)
      setTimeout(done, milliseconds)
    },
  })
}

export async function savedNotes(server: IServer): Promise<unknown[]> {
  return server.firstColumn('select text from ss_notes order by id')
}

export async function answerOf(target: IStreamTarget, server: IServer): Promise<{ next: string; open: number }> {
  const next = await settledWithin(ANSWER_MS, target.execute('select 1 as one')).then(
    () => 'answers',
    (error: Error) => error.message
  )
  return { next, open: await server.openWork(target.program) }
}

export const ANSWERS = { next: 'answers', open: 0 }
