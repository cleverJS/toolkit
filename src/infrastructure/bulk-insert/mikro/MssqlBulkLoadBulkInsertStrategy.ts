import { destroyingOnFailure } from '../../../utils/helpers/streams'
import { IMssqlColumnDescriptor, IMssqlSchemaInspector } from '../knex/mssql/MssqlSchemaInspector'
import { assertConnectionUsable, IMssqlBulkLoadFlags, ITediousConnection, normaliseTableKey, prepareBulkLoad } from '../shared/mssqlBulkLoad'
import { IMssqlColumnRow, quotedMssqlName } from '../shared/mssqlColumns'
import { textColumn } from '../shared/mssqlText'
import { TValueAsSent } from '../shared/sqlFragment'
import { TableCache } from '../shared/TableCache'
import { warnOnce } from '../shared/warnOnce'

import { loadThrough } from './allowBulkLoad'
import { IMikroBulkInsertContext, IMikroBulkInsertStrategy } from './IMikroBulkInsertStrategy'
import { KyselyChunkedBulkInsertStrategy } from './KyselyChunkedBulkInsertStrategy'
import { KyselyMssqlSchemaInspector, readMssqlColumns } from './KyselyMssqlSchemaInspector'

const STRATEGY_NAME = 'MssqlBulkLoadBulkInsertStrategy'

// Re-exported for API stability: this type was declared here before the
// BulkLoad core moved to shared/mssqlBulkLoad.ts, and it is part of the
// public `@cleverjs/toolkit/mikro` surface (via ITediousConnectionFactory).
export type { ITediousConnection }

/**
 * Caller-managed tedious connection source. The strategy invokes `acquire()` once
 * per BulkLoad and unconditionally invokes `release()` afterwards (passing the
 * original error if the BulkLoad failed) so the caller can decide whether to
 * return the connection to a pool, close it, or quarantine it.
 *
 * A simple "one connection per call" implementation is fine for typical use:
 * ```ts
 * import { Connection } from 'tedious'
 * const factory: ITediousConnectionFactory = {
 *   acquire: () => new Promise((resolve, reject) => {
 *     const conn = new Connection(config)
 *     conn.on('connect', err => err ? reject(err) : resolve(conn))
 *     conn.connect()
 *   }),
 *   release: (conn) => conn.close?.(),
 * }
 * ```
 */
export interface ITediousConnectionFactory {
  acquire(): Promise<ITediousConnection>
  release(conn: ITediousConnection, err?: unknown): void | Promise<void>
}

export interface IMssqlBulkLoadOptions {
  /**
   * Source of tedious connections of your own for the BulkLoad. Leave it out:
   * the BulkLoad then runs on a connection of MikroORM, inside a transaction on
   * its connection. This needs `onCreateConnection: allowBulkLoad` in the
   * configuration of MikroORM.
   */
  factory?: ITediousConnectionFactory

  /**
   * Only with `factory`: override for schema discovery. When omitted, the
   * strategy uses `KyselyMssqlSchemaInspector(ctx.kysely)` — i.e. introspection
   * runs through MikroORM's Kysely (same connection pool MikroORM uses for ORM
   * queries).
   */
  inspector?: IMssqlSchemaInspector

  /** BulkLoad request timeout in ms. `0` means no limit. Leave it out to use the connection's `requestTimeout`. */
  timeout?: number

  /** tedious BulkLoad behavior flags — see `Options` in `tedious/lib/bulk-load.d.ts`. */
  bulkOptions?: IMssqlBulkLoadFlags

  /** Cache schemas across `execute()` calls. Default `true`. Disable when table DDL may change at runtime. */
  cacheSchema?: boolean

  /**
   * Only with `factory`, whose connections are not part of a MikroORM
   * transaction. When `true` (default), the rows go in batches of INSERT inside a
   * transaction. When `false`, throw.
   */
  fallbackInTransaction?: boolean

  /** Batch size where the rows go in batches. Default 1000. */
  fallbackBatchSize?: number
}

const MISSING_LINE =
  'bulkInsert() of MikroRepository inserts in batches, because MikroORM does not prepare its connections for BulkLoad, ' +
  'which is several times faster. Add `onCreateConnection: allowBulkLoad` to the configuration of MikroORM, ' +
  "with `import { allowBulkLoad } from '@cleverjs/toolkit/mikro'`"

/**
 * MSSQL streaming bulk insert via tedious' TDS `BulkLoad` (BCP) path, the
 * default of `MikroRepository` on SQL Server. It runs on the connection Kysely
 * holds, so inside a transaction the rows belong to that transaction. The
 * BulkLoad itself is shared with the knex strategy (`shared/mssqlBulkLoad.ts`).
 *
 * Without `onCreateConnection: allowBulkLoad` in the configuration of MikroORM
 * the rows go in batches of INSERT (`KyselyChunkedBulkInsertStrategy`), with one
 * warning per process.
 *
 * With a `factory` the BulkLoad runs on a connection of the caller instead,
 * outside a transaction only:
 *   - Identity / computed columns are silently dropped from the payload.
 *   - On BulkLoad rejection the connection may be left mid-token-stream;
 *     `factory.release(conn, err)` should treat a non-null `err` as a signal
 *     to drop the connection rather than reuse it.
 */
export class MssqlBulkLoadBulkInsertStrategy implements IMikroBulkInsertStrategy {
  readonly #columns: TableCache<IMssqlColumnRow[]>
  readonly #schemas: TableCache<IMssqlColumnDescriptor[]>
  private readonly fallback: KyselyChunkedBulkInsertStrategy

  public constructor(private readonly options: IMssqlBulkLoadOptions = {}) {
    this.#columns = new TableCache(options.cacheSchema)
    this.#schemas = new TableCache(options.cacheSchema)
    this.fallback = new KyselyChunkedBulkInsertStrategy(options.fallbackBatchSize)
  }

  public async execute(ctx: IMikroBulkInsertContext): Promise<number> {
    const { factory, fallbackInTransaction = true } = this.options
    if (!factory) {
      return destroyingOnFailure(ctx.stream, async () => (await this.#loadThroughKysely(ctx)) ?? this.fallback.execute(ctx))
    }
    if (ctx.isInTransaction || ctx.kysely.isTransaction) {
      if (!fallbackInTransaction) {
        throw new Error(
          `${STRATEGY_NAME}: BulkLoad on a connection of \`factory\` cannot run inside a MikroORM transaction. ` +
            'Leave `factory` out, enable `fallbackInTransaction` (default) or invoke `bulkInsert` outside any MikroORM transaction, `scope.transaction()` included.'
        )
      }
      return this.fallback.execute(ctx)
    }

    return this.#loadThroughFactory(ctx, factory)
  }

  async #loadThroughKysely({ kysely, stream, objectToDBmapping, valueAsSent, ...ctx }: IMikroBulkInsertContext): Promise<number | undefined> {
    const { timeout, bulkOptions } = this.options
    const table = quotedMssqlName(ctx.table)
    const columns = await this.#columns.read(table, () => readMssqlColumns(kysely, table))
    const count = await loadThrough(kysely, async (connection, types) => {
      const load = await prepareBulkLoad({
        strategy: STRATEGY_NAME,
        table,
        stream,
        objectToDBmapping,
        readSchema: () => columns.map((column) => textColumn(column, types)),
        dropsGenerated: false,
        valueAsSent,
        timeout,
        bulkOptions,
      })
      return load ? load(connection) : 0
    })
    if (count === undefined) {
      warnOnce(MISSING_LINE)
    }
    return count
  }

  async #loadThroughFactory(ctx: IMikroBulkInsertContext, factory: ITediousConnectionFactory): Promise<number> {
    const { kysely, table, stream, objectToDBmapping, valueAsSent } = ctx
    const { timeout, bulkOptions, inspector = new KyselyMssqlSchemaInspector(kysely) } = this.options
    const valueForTedious: TValueAsSent = (field, value) => (valueAsSent && !(value instanceof Date) ? valueAsSent(field, value) : value)
    const load = await prepareBulkLoad({
      strategy: STRATEGY_NAME,
      table,
      stream,
      objectToDBmapping,
      readSchema: () => this.#schemas.read(normaliseTableKey(table), () => inspector.inspect(table)),
      dropsGenerated: true,
      valueAsSent: valueForTedious,
      timeout,
      bulkOptions,
    })
    if (!load) {
      return 0
    }
    const connection = await factory.acquire()

    let bulkLoadError: unknown = null
    try {
      assertConnectionUsable(connection, STRATEGY_NAME, 'factory.acquire()')
      return await load(connection)
    } catch (err) {
      bulkLoadError = err
      throw err
    } finally {
      // Hand the error back so the factory can poison/drop the connection rather
      // than return a possibly-broken socket to its pool.
      try {
        await factory.release(connection, bulkLoadError)
      } catch {
        // best-effort — release errors should not mask the result or the first error
      }
    }
  }
}
