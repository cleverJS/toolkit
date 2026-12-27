import { CompiledQuery, type Kysely } from 'kysely'

import { destroyingOnFailure } from '../../../utils/helpers/streams'
import { copyRows, IPgSession, isCopyInstalled, PgColumns } from '../shared/pgCopyCsv'
import { warnOnce } from '../shared/warnOnce'

import { IMikroBulkInsertContext, IMikroBulkInsertStrategy } from './IMikroBulkInsertStrategy'
import { KyselyChunkedBulkInsertStrategy } from './KyselyChunkedBulkInsertStrategy'

/**
 * Minimal structural subset of `pg.PoolClient` the strategy depends on.
 * Declared inline so `pg` stays an optional peer dependency at the type level.
 */
interface IPgPoolClient {
  query: ((queryStream: NodeJS.WritableStream) => NodeJS.WritableStream) & IPgSession['query']
  release: () => void
}

/**
 * Minimal structural subset of `pg.Pool`. A function-shaped acquirer is also
 * accepted so callers can adapt non-pg pooling layers.
 */
export interface IPgPoolLike {
  connect(): Promise<IPgPoolClient>
}

export interface IPostgresCopyOptions {
  /**
   * `pg.Pool` for a COPY outside a transaction. Leave it out: the strategy then
   * uses a connection of MikroORM. Inside a transaction it always uses the
   * connection of that transaction.
   */
  pool?: IPgPoolLike

  /** Has no effect since 4.1, because COPY runs inside a transaction too. */
  fallbackInTransaction?: boolean

  /** Batch size where the packages for COPY are not installed and the rows go in batches. Default 1000. */
  fallbackBatchSize?: number
}

const MISSING_PACKAGE =
  "bulkInsert() of MikroRepository inserts in batches, because the package 'pg-copy-streams' or 'pg' is not installed. " +
  'With both the rows go with COPY, which is several times faster: pnpm add pg pg-copy-streams'

/**
 * PostgreSQL streaming bulk insert via `COPY ... FROM STDIN`, the default of
 * `MikroRepository` on PostgreSQL. It runs on the connection Kysely holds, so
 * inside a transaction the rows belong to that transaction. The COPY itself is
 * shared with the knex strategy (`shared/pgCopyCsv.ts`).
 *
 * Without the packages `pg` and `pg-copy-streams` the rows go in batches of
 * INSERT (`KyselyChunkedBulkInsertStrategy`), with one warning per process.
 */
export class PostgresCopyBulkInsertStrategy implements IMikroBulkInsertStrategy {
  readonly #columns = new PgColumns()
  readonly #batches: KyselyChunkedBulkInsertStrategy

  public constructor(private readonly options: IPostgresCopyOptions = {}) {
    this.#batches = new KyselyChunkedBulkInsertStrategy(options.fallbackBatchSize)
  }

  public async execute(ctx: IMikroBulkInsertContext): Promise<number> {
    if (!isCopyInstalled()) {
      warnOnce(MISSING_PACKAGE)
      return this.#batches.execute(ctx)
    }
    return destroyingOnFailure(ctx.stream, () => this.#copyOnConnection(ctx))
  }

  async #copyOnConnection(ctx: IMikroBulkInsertContext): Promise<number> {
    if (ctx.isInTransaction || ctx.kysely.isTransaction) {
      return this.#copy(ctx, sessionOf(ctx.kysely))
    }
    if (!this.options.pool) {
      return ctx.kysely.connection().execute((held) => this.#copy(ctx, sessionOf(held)))
    }
    const client = await this.options.pool.connect()
    try {
      return await this.#copy(ctx, { query: (sql, parameters) => client.query(sql, parameters), send: (copy) => client.query(copy) })
    } finally {
      try {
        client.release()
      } catch {
        // best-effort — release errors should not mask a successful COPY result
      }
    }
  }

  #copy({ table, objectToDBmapping, stream, valueAsSent }: IMikroBulkInsertContext, session: IPgSession): Promise<number> {
    return copyRows({ table, columns: this.#columns, objectToDBmapping, rows: stream, session, valueAsSent })
  }
}

function sessionOf(kysely: Kysely<any>): IPgSession {
  return {
    query: (sql, parameters) => kysely.executeQuery(CompiledQuery.raw(sql, parameters)),
    send: (copy) => kysely.executeQuery({ ...CompiledQuery.raw(''), sql: copy as unknown as string }),
  }
}
