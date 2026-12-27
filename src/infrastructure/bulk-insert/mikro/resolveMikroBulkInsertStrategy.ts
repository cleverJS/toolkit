import type { Kysely } from 'kysely'

import { detectKyselyDialect, KyselyDialect } from './detectKyselyDialect'
import { IMikroBulkInsertStrategy } from './IMikroBulkInsertStrategy'
import { KyselyChunkedBulkInsertStrategy } from './KyselyChunkedBulkInsertStrategy'
import { ITediousConnectionFactory, MssqlBulkLoadBulkInsertStrategy } from './MssqlBulkLoadBulkInsertStrategy'
import { IPgPoolLike, PostgresCopyBulkInsertStrategy } from './PostgresCopyBulkInsertStrategy'

export interface IMikroBulkInsertResolverDeps {
  /** Kysely instance used for dialect detection. Pass `em.getKysely()`. */
  kysely: Kysely<any>

  /**
   * Optional override of the detected dialect. Useful for tests or when running
   * against a dialect Kysely doesn't expose recognizably (e.g. custom adapters).
   */
  dialect?: KyselyDialect

  /** PostgreSQL: `pg.Pool` for a COPY outside a transaction. Leave it out to use a connection of MikroORM. */
  pgPool?: IPgPoolLike

  /** MSSQL: tedious connections of your own for a BulkLoad outside a transaction. Leave it out to use those of MikroORM. */
  mssqlFactory?: ITediousConnectionFactory

  /** Batch size for the fallback / chunked path (default 1000). */
  fallbackBatchSize?: number
}

/**
 * Picks an `IMikroBulkInsertStrategy` based on the Kysely dialect and which
 * driver-specific resources the caller provided. `MikroRepository` calls it
 * without any when no strategy is configured.
 *
 * Selection rules:
 *   - `postgres` → `PostgresCopyBulkInsertStrategy` (streaming COPY)
 *   - `mssql` → `MssqlBulkLoadBulkInsertStrategy` (TDS BulkLoad)
 *   - anything else → `KyselyChunkedBulkInsertStrategy` (multi-row INSERT)
 */
export function resolveMikroBulkInsertStrategy(deps: IMikroBulkInsertResolverDeps): IMikroBulkInsertStrategy {
  const dialect = deps.dialect ?? detectKyselyDialect(deps.kysely)

  if (dialect === 'postgres') {
    return new PostgresCopyBulkInsertStrategy({
      pool: deps.pgPool,
      fallbackBatchSize: deps.fallbackBatchSize,
    })
  }

  if (dialect === 'mssql') {
    return new MssqlBulkLoadBulkInsertStrategy({
      factory: deps.mssqlFactory,
      fallbackBatchSize: deps.fallbackBatchSize,
    })
  }

  return new KyselyChunkedBulkInsertStrategy(deps.fallbackBatchSize)
}
