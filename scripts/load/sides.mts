// The toolkit on Knex and on MikroORM behind one interface, so that the operations need not know which library runs.
import { createRequire } from 'node:module'

import { currentOp, type IWatcher, watchPostgres, watchTedious } from './driver-watch.mts'
import { addressOf, appNameOf, tableOf, type TDatabase, type TLibrary } from './observers.mts'

const require = createRequire(import.meta.url)

export const BATCH_ROWS = 125

/** The names that the adapters of the condition builder have for the two databases. */
const DIALECTS: Record<TDatabase, string> = { postgresql: 'postgres', mssql: 'mssql' }

/**
 * The end of a cut connection can get lost on its way, at least on macOS. `pg` then waits for ever, unless keep-alive finds the
 * dead connection. tedious has it on, after 30 seconds.
 */
const KEEP_ALIVE = { keepAlive: true, keepAliveInitialDelayMillis: 10_000 }

export interface ISideOptions {
  /** The folder of the built toolkit. */
  dist: string
  library: TLibrary
  database: TDatabase
  proxyPort: number
  poolSize: number
  watcher: IWatcher
  /** Knex: how long a call waits for a connection of the pool. */
  acquireTimeoutMs: number
}

export interface IPoolState {
  used: number
  free: number
  waiting: number
  /** Connections that open or are being checked. */
  pending: number
}

export interface ISide {
  scope: any
  rows: any
  /** The table of `rows`, but `bulkInsert()` writes INSERTs of BATCH_ROWS rows. */
  batches: any
  unique: any
  counters: any
  fixed: any
  /** The answer of insertMany() as pairs: the seq of an item and its id. Knex returns rows, MikroORM the ids in the order of the items. */
  idsOf(answer: any[], items: { seq: number }[]): [seq: number, id: number][]
  /** Queries for `scope.stream()`. */
  rowsOf(op: string, isRaw: boolean): any
  fixedRows(upTo: number, isRaw: boolean): any
  /** Runs the work as a request of a service does. MikroORM has a context for it. */
  asRequest<T>(work: () => Promise<T>): Promise<T>
  /** Other code of the service, which does not use the toolkit. Only with Knex. */
  plainTransaction?(work: (trx: any, table: string) => Promise<unknown>): Promise<unknown>
  pool(): IPoolState
  close(): Promise<void>
}

/** The parts of the toolkit that are the same for both libraries, and its condition builder. */
export interface IToolkit {
  isRolledBack(error: unknown): boolean
  isUniqueViolation(error: unknown): boolean
  isDeadlock(error: unknown): boolean
  paginator(perPage: number): unknown
  where(fields: object): unknown
}

export function loadToolkit(dist: string): IToolkit {
  const { TransactionRolledBackError, Paginator, isUniqueViolation, isDeadlock } = require(`${dist}/index.js`)
  const { ConditionBuilder } = require('@cleverjs/condition-builder')
  return {
    isRolledBack: (error) => error instanceof TransactionRolledBackError,
    isUniqueViolation,
    isDeadlock,
    paginator: (perPage) => new Paginator({ perPage }),
    where: (fields) => ConditionBuilder.create(fields).build(),
  }
}

export async function openSide(options: ISideOptions): Promise<ISide> {
  return options.library === 'knex' ? openKnex(options) : openMikro(options)
}

const tarnPools = new Set<any>()
let isTarnWatched = false

/** Both libraries use the pool of tarn, except MikroORM on PostgreSQL. `owner` is the package whose tarn counts. */
function watchTarn(owner: string, watcher: IWatcher): void {
  tarnPools.clear()
  if (isTarnWatched) return
  isTarnWatched = true
  const { Pool } = createRequire(require.resolve(owner))('tarn')
  const { acquire, release } = Pool.prototype
  Pool.prototype.acquire = function (...args: any[]) {
    tarnPools.add(this)
    return acquire.apply(this, args)
  }
  Pool.prototype.release = function (...args: any[]) {
    const isReleased = release.apply(this, args)
    if (!isReleased) watcher.violation('released-twice', currentOp.getStore(), new Error('release').stack!.split('\n').slice(2, 6).join(' '))
    return isReleased
  }
}

function tarnState(): IPoolState {
  const state = { used: 0, free: 0, waiting: 0, pending: 0 }
  for (const pool of tarnPools) {
    state.used += pool.numUsed()
    state.free += pool.numFree()
    state.waiting += pool.numPendingAcquires()
    state.pending += pool.numPendingCreates() + pool.numPendingValidations()
  }
  return state
}

/** Knex keeps one waiting list for the requests of all its SQL Server connections, so each request remembers who made it. */
function nameTheMakerOfEachRequest(client: any): void {
  const { prototype } = client.constructor
  // The list belongs to the class, so a new pool would inherit what still waits.
  prototype.requestQueue.splice(0)
  if (prototype.isNamingMakers) return
  prototype.isNamingMakers = true
  const makeRequest = prototype._makeRequest
  prototype._makeRequest = function (...args: any[]) {
    return Object.assign(makeRequest.apply(this, args), { madeBy: currentOp.getStore() })
  }
}

function openKnex({ dist, database, proxyPort, poolSize, watcher, acquireTimeoutMs }: ISideOptions): ISide {
  const { AdapterType, ConditionAdapterRegistry, KnexConditionAdapter } = require('@cleverjs/condition-builder')
  const { KnexConnectionScope, KnexRepository, FallbackBulkInsertStrategy } = require(`${dist}/knex.js`)
  const { IdentityMapper } = require(`${dist}/index.js`)
  const { user, password, name } = addressOf(database)
  const login = { host: '127.0.0.1', port: proxyPort, user, password, database: name }
  const appName = appNameOf('knex')
  watchTarn('knex', watcher)

  const ignore = (): void => undefined
  const db = require('knex')({
    client: database === 'mssql' ? 'mssql' : 'pg',
    acquireConnectionTimeout: acquireTimeoutMs,
    connection:
      database === 'mssql'
        ? { ...login, options: { trustServerCertificate: true, appName } }
        : { ...login, ...KEEP_ALIVE, application_name: appName },
    pool: {
      min: 0,
      max: poolSize,
      afterCreate: (connection: any, done: (error: any, connection: any) => void) => {
        if (database === 'mssql') watchTedious(connection, watcher)
        else watchPostgres(connection, watcher)
        done(undefined, connection)
      },
    },
    // Knex writes a warning for each lost connection.
    log: { warn: ignore, error: ignore, debug: ignore, deprecate: ignore },
  })
  if (database === 'mssql') nameTheMakerOfEachRequest(db.client)

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect: DIALECTS[database] }))
  const scope = new KnexConnectionScope(db)
  const rows = tableOf('rows', 'knex')
  const fixed = tableOf('fixed', 'knex')
  const repository = (table: string, more = {}): any =>
    new KnexRepository(scope, new IdentityMapper(), { table, primary: ['id'], conditionRegistry, ...more })

  return {
    scope,
    rows: repository(rows),
    batches: repository(rows, { bulkInsertStrategy: new FallbackBulkInsertStrategy(BATCH_ROWS) }),
    unique: repository(tableOf('unique', 'knex')),
    counters: repository(tableOf('counter', 'knex')),
    fixed: repository(fixed),
    idsOf: (answer) => answer.map(({ seq, id }) => [seq, id]),
    rowsOf: (op, isRaw) => {
      const knex = scope.getConnection()
      return isRaw ? knex.raw(`select id, op, seq, num, val from ${rows} where op = ? order by seq`, [op]) : knex(rows).where({ op }).orderBy('seq')
    },
    fixedRows: (upTo, isRaw) => {
      const knex = scope.getConnection()
      return isRaw
        ? knex.raw(`select id, val from ${fixed} where id <= ? order by id`, [upTo])
        : knex(fixed).select('id', 'val').where('id', '<=', upTo).orderBy('id')
    },
    asRequest: (work) => work(),
    plainTransaction: (work) => db.transaction((trx: any) => work(trx, tableOf('plain', 'knex'))),
    pool: tarnState,
    close: () => db.destroy(),
  }
}

function defineEntities(): Record<'rows' | 'unique' | 'counter' | 'fixed', { Entity: any; schema: any }> {
  const { BaseEntity, EntitySchema } = require('@mikro-orm/core')
  const entity = (table: 'rows' | 'unique' | 'counter' | 'fixed', properties: any): { Entity: any; schema: any } => {
    const tableName = tableOf(table, 'mikro')
    const Entity = { [tableName]: class extends BaseEntity {} }[tableName]
    return { Entity, schema: new EntitySchema({ class: Entity, tableName, properties }) }
  }
  const id = { type: 'integer', primary: true }
  const generatedId = { ...id, autoincrement: true }
  const integer = { type: 'integer' }
  const text = (length: number): object => ({ type: 'string', length })
  return {
    rows: entity('rows', { id: generatedId, op: text(40), seq: integer, num: integer, val: text(60) }),
    unique: entity('unique', { id: generatedId, code: { ...text(20), unique: true } }),
    counter: entity('counter', { id, value: integer }),
    fixed: entity('fixed', { id, val: text(60) }),
  }
}

async function openMikro({ dist, database, proxyPort, poolSize, watcher }: ISideOptions): Promise<ISide> {
  const { AdapterType, ConditionAdapterRegistry, KyselyConditionAdapter, MikroOrmConditionAdapter } = require('@cleverjs/condition-builder')
  const { RequestContext } = require('@mikro-orm/core')
  const { MikroConnectionScope, MikroRepository, KyselyChunkedBulkInsertStrategy, allowBulkLoad } = require(`${dist}/mikro.js`)
  const { MikroIdentityMapper } = require(`${dist}/index.js`)
  const { sql } = require('kysely')
  const { user, password, name } = addressOf(database)
  const appName = appNameOf('mikro')
  const entities = defineEntities()

  const options = {
    entities: Object.values(entities).map(({ schema }) => schema),
    pool: { min: 0, max: poolSize },
    dbName: name,
    host: '127.0.0.1',
    port: proxyPort,
    user,
    password,
    logger: () => undefined,
  }
  const pgPools: any[] = []
  const connect = (): Promise<any> => {
    if (database === 'mssql') {
      watchTarn('@mikro-orm/mssql', watcher)
      return require('@mikro-orm/mssql').MikroORM.init({
        ...options,
        driverOptions: { options: { appName, trustServerCertificate: true } },
        onCreateConnection: async (connection: any) => {
          watchTedious(connection, watcher)
          await allowBulkLoad(connection)
        },
      })
    }
    const onPoolCreated = (pool: any): void => {
      pgPools.push(pool)
      pool.on('connect', (client: any) => watchPostgres(client, watcher))
    }
    return require('@mikro-orm/postgresql').MikroORM.init({ ...options, driverOptions: { ...KEEP_ALIVE, application_name: appName, onPoolCreated } })
  }
  const orm = await connect()

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: DIALECTS[database] }))
  conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter({ dialect: DIALECTS[database] }))
  const scope = new MikroConnectionScope(orm.em)
  const repository = ({ Entity }: { Entity: any }, more = {}): any =>
    new MikroRepository(scope, new MikroIdentityMapper(Entity), { entityClass: Entity, conditionRegistry, ...more })
  const rows = tableOf('rows', 'mikro')
  const fixed = tableOf('fixed', 'mikro')

  return {
    scope,
    rows: repository(entities.rows),
    batches: repository(entities.rows, { bulkInsertStrategy: new KyselyChunkedBulkInsertStrategy(BATCH_ROWS) }),
    unique: repository(entities.unique),
    counters: repository(entities.counter),
    fixed: repository(entities.fixed),
    idsOf: (answer, items) => answer.map((id, index) => [items[index].seq, id]),
    rowsOf: (op, isRaw) =>
      isRaw
        ? sql`select id, op, seq, num, val from ${sql.table(rows)} where op = ${op} order by seq`
        : scope.getConnection().getKysely().selectFrom(rows).selectAll().where('op', '=', op).orderBy('seq'),
    fixedRows: (upTo, isRaw) =>
      isRaw
        ? sql`select id, val from ${sql.table(fixed)} where id <= ${upTo} order by id`
        : scope.getConnection().getKysely().selectFrom(fixed).select(['id', 'val']).where('id', '<=', upTo).orderBy('id'),
    asRequest: (work) => RequestContext.create(orm.em, work),
    pool: () => {
      if (database === 'mssql') return tarnState()
      const sum = (count: (pool: any) => number): number => pgPools.reduce((total, pool) => total + count(pool), 0)
      return {
        used: sum(({ totalCount, idleCount }) => totalCount - idleCount),
        free: sum(({ idleCount }) => idleCount),
        waiting: sum(({ waitingCount }) => waitingCount),
        pending: 0,
      }
    },
    close: () => orm.close(true),
  }
}
