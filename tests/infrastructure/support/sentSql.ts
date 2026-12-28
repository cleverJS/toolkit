import type { Pool, PoolClient } from 'pg'
import type { Connection, Request } from 'tedious'

function textOf(query: unknown): string {
  return typeof query === 'string' ? query : String((query as { text?: unknown }).text)
}

export function recordPostgresClientSql(client: PoolClient, texts: string[]): void {
  const send = client.query.bind(client) as (...args: unknown[]) => unknown
  client.query = ((...args: unknown[]) => {
    texts.push(textOf(args[0]))
    return send(...args)
  }) as typeof client.query
}

export function recordPostgresSql(pool: Pool, texts: string[]): void {
  pool.on('connect', (client: PoolClient) => recordPostgresClientSql(client, texts))
}

export function recordSqlServerSql(connection: Connection, texts: string[]): void {
  const send = connection.execSql.bind(connection) as (request: Request) => void
  connection.execSql = (request: Request) => {
    texts.push(String(request.sqlTextOrProcedure))
    send(request)
  }
}

export function recordBulkLoads(connection: Connection, texts: string[]): void {
  const load = connection.execBulkLoad.bind(connection) as (...args: unknown[]) => void
  connection.execBulkLoad = (...args: unknown[]) => {
    texts.push((args[0] as { getBulkInsertSql(): string }).getBulkInsertSql())
    load(...args)
  }
}
