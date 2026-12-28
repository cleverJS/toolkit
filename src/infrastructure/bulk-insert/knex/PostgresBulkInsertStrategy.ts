import type { Knex } from 'knex'
import type { Client } from 'pg'
import { PassThrough } from 'stream'

import { destroyingOnFailure } from '../../../utils/helpers/streams'
import { callAfterEnd } from '../../scope/refusals'
import { IBulkInsertOptions, IBulkInsertStrategy } from '../IBulkInsertStrategy'
import { copyRows, PgColumns } from '../shared/pgCopyCsv'

/**
 * PostgreSQL-specific bulk insert implementation using COPY command. The COPY
 * itself is shared with the Mikro-side strategy (`shared/pgCopyCsv.ts`).
 */
export class PostgresBulkInsertStrategy implements IBulkInsertStrategy<Knex> {
  readonly #columns = new PgColumns()

  public async execute<T>(knex: Knex, stream: PassThrough & AsyncIterable<T>, options: IBulkInsertOptions): Promise<number> {
    return destroyingOnFailure(stream, () => this.#copy(knex, stream, options))
  }

  async #copy(knex: Knex, rows: PassThrough, options: IBulkInsertOptions): Promise<number> {
    const client = knex.client as unknown as Knex.Client
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const connection: Client = await client.acquireConnection()
    const whileOpen = (): Client => {
      if (knex.isTransaction && (knex as Knex.Transaction).isCompleted()) {
        throw callAfterEnd()
      }
      return connection
    }

    try {
      return await copyRows({
        ...options,
        columns: this.#columns,
        rows,
        session: {
          query: (sql, parameters) => whileOpen().query(sql, parameters),
          send: (copy) => whileOpen().query(copy as never),
        },
      })
    } finally {
      await client.releaseConnection(connection)
    }
  }
}
