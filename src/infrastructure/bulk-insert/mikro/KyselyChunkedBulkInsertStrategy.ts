import { sql } from 'kysely'

import { maxRowsPerInsert } from '../shared/insertLimits'

import { detectKyselyDialect } from './detectKyselyDialect'
import { IMikroBulkInsertContext, IMikroBulkInsertStrategy } from './IMikroBulkInsertStrategy'

type TRow = Record<string, unknown>

const DEFAULT_BATCH_SIZE = 1000
const NULL_OF_ANY_TYPE = sql`null`

/**
 * Mikro bulk insert in batches: one multi-row INSERT via Kysely for `batchSize`
 * rows. It is the default where the toolkit has no faster way for the database.
 *
 * Participates in MikroORM transactions, because the batches run on the
 * connection of the current scope.
 *
 * Performance: O(rows / batchSize) round-trips; `batchSize` is lowered when the
 * columns would exceed what one statement of the database takes.
 */
export class KyselyChunkedBulkInsertStrategy implements IMikroBulkInsertStrategy {
  private readonly batchSize: number

  public constructor(batchSize: number = DEFAULT_BATCH_SIZE) {
    if (!Number.isInteger(batchSize) || batchSize <= 0) {
      throw new Error(`KyselyChunkedBulkInsertStrategy: batchSize must be a positive integer, got ${batchSize}`)
    }
    this.batchSize = batchSize
  }

  public async execute({ kysely, table, stream, objectToDBmapping, valueAsSent }: IMikroBulkInsertContext): Promise<number> {
    const fields = Object.entries(objectToDBmapping)
    const batchSize = Math.min(this.batchSize, maxRowsPerInsert(detectKyselyDialect(kysely), fields.length))
    const valueOf = (row: TRow, key: string): unknown => {
      const value = valueAsSent ? valueAsSent(key, row[key]) : row[key]
      return value === null ? NULL_OF_ANY_TYPE : value
    }
    const byColumn = (row: TRow): TRow => {
      const given = fields.filter(([key]) => Object.hasOwn(row, key))
      return Object.fromEntries(given.map(([key, column]) => [column, valueOf(row, key)]))
    }

    let total = 0
    let batch: TRow[] = []

    const flush = async (): Promise<void> => {
      if (batch.length === 0) return
      await kysely.insertInto(table).values(batch).execute()
      total += batch.length
      batch = []
    }

    for await (const row of stream) {
      batch.push(byColumn(row))

      if (batch.length >= batchSize) {
        await flush()
      }
    }

    await flush()
    return total
  }
}
