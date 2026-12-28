import type { Knex } from 'knex'
import type { Connection } from 'tedious'

export type TPooledConnection = Connection & { readonly inTransaction?: boolean; __knexTxId?: string; __knex__disposed?: unknown }

export async function takeConnection(knex: Knex): Promise<TPooledConnection> {
  const client = knex.client as Knex.Client
  const connection = (await client.acquireConnection()) as TPooledConnection
  if (knex.isTransaction || !connection.inTransaction) {
    return connection
  }
  connection.__knex__disposed ??= 'given back to the pool with an open transaction'
  await client.releaseConnection(connection)
  return takeConnection(knex)
}
