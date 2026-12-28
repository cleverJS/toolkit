import type { Knex } from 'knex'
import type { Request, Connection as TediousConnection } from 'tedious'

import { knexDialectOf } from '../knexDialect'
import { takeConnection } from '../scope/takeConnection'

import { cursorRows, MAX_BATCH_ROWS, postgresCursor } from './cursorRows'
import { gate } from './gate'
import type { IReading, TBatches, TReadBatches } from './RowStream'

export type TKnexRead<R> = PromiseLike<R[]> & { toSQL(): Knex.Sql }

type TConnection = TediousConnection & { readonly inTransaction: boolean; readonly __knexUid?: string }

interface ILevel {
  inTurn(send: () => Promise<void>): Promise<void>
}

interface IKnexClient extends Knex.Client {
  driver: { Request: typeof Request }
  _assignBindings(request: Request, bindings: readonly unknown[]): void
  processResponse(query: { response: unknown[] }): unknown[]
}

interface IRead {
  client: IKnexClient
  query: Knex.Sql
  isInTransaction: boolean
  toRows: (rows: unknown[]) => unknown[]
}

const KEEP_TRANSACTION_AFTER_CANCEL = 'set xact_abort off; '

export function knexRows(knex: Knex, query: unknown, level: ILevel | undefined): TReadBatches | undefined {
  const dialect = knexDialectOf(knex)
  if (dialect !== 'postgresql' && dialect !== 'mssql') {
    return undefined
  }
  const client = knex.client as IKnexClient
  const statement = compileKnexRead(query, knex.isTransaction === true, client)
  if (dialect === 'mssql') {
    assertKnownClient(client)
  }
  return async function* (reading) {
    const connection: unknown = await takeConnection(knex)
    try {
      if (reading.mayStart()) {
        yield* dialect === 'mssql' ? requestRows(statement, connection as TConnection, level, reading) : postgresRows(statement, connection)
      }
    } finally {
      await client.releaseConnection(connection)
    }
  }
}

function compileKnexRead(query: unknown, isInTransaction: boolean, client: IKnexClient): IRead {
  const builder = query as Partial<Knex.QueryBuilder> | null | undefined
  const compiled = builder?.toSQL?.()
  if (!builder?.queryContext || !compiled || !['select', 'raw'].includes(compiled.method)) {
    throw new Error('KnexConnectionScope.stream() takes a Knex select or raw() query, not run yet')
  }
  const context: unknown = builder.queryContext()
  return { client, query: compiled, isInTransaction, toRows: (rows) => client.postProcessResponse(rows, context) as unknown[] }
}

function postgresRows({ client, query, isInTransaction, toRows }: IRead, connection: unknown): TBatches {
  const run = async (sql: string, bindings: readonly unknown[] = []): Promise<unknown[]> => {
    const { response } = (await client.query(connection, { sql, bindings })) as { response: { rows?: unknown[] } }
    return response.rows ?? []
  }
  const fetch = async (sql: string): Promise<{ received: number; rows: unknown[] }> => {
    const rows = await run(sql)
    return { received: rows.length, rows: toRows(rows) }
  }
  return cursorRows({ run, fetch }, postgresCursor(isInTransaction), { sql: query.sql, parameters: query.bindings })
}

async function* requestRows(read: IRead, connection: TConnection, level: ILevel | undefined, { stopped, mayStart }: IReading): TBatches {
  const { client, isInTransaction, toRows } = read
  const mayWrite = isInTransaction && read.query.method === 'raw'
  const { sql, bindings } = read.query.toNative()
  let waiting: unknown[] = []
  let failure: (Error & { code?: string }) | undefined
  let state = 'waiting' as 'waiting' | 'sent' | 'ended'
  let isReading = true
  let wake = (): void => undefined
  const ended = gate()

  const end = (error?: Error | null): void => {
    failure = error ?? undefined
    state = 'ended'
    request.pause()
    ended.open()
    wake()
  }
  const request = new client.driver.Request(isInTransaction && !mayWrite ? KEEP_TRANSACTION_AFTER_CANCEL + sql : sql, end)
  request.on('row', (columns: unknown) => {
    if (isReading) {
      waiting.push(columns)
      if (waiting.length >= MAX_BATCH_ROWS) {
        request.pause()
      }
      wake()
    }
  })
  client._assignBindings(request, bindings)

  const send = async (): Promise<void> => {
    if (isReading) {
      state = 'sent'
      client.emit('query', { __knexUid: connection.__knexUid, sql, bindings })
      connection.execSql(request)
      await ended.opened
    }
  }
  const endOnServer = async (): Promise<void> => {
    const isCancelled = state === 'sent' && !mayWrite
    if (isCancelled) {
      connection.cancel()
    }
    if (state === 'waiting') {
      mayStart()
    } else if (state === 'sent') {
      request.resume()
      await ended.opened
    }
    if (failure && !(isCancelled && failure.code === 'ECANCEL')) {
      throw failure
    }
    if (isInTransaction && !connection.inTransaction) {
      throw new Error('SQL Server ended this transaction while the rows of a stream were read')
    }
  }

  const answered = level ? level.inTurn(send) : send()
  answered.catch(end)
  stopped.addEventListener('abort', () => wake())
  try {
    while (!stopped.aborted && (waiting.length > 0 || state !== 'ended')) {
      if (waiting.length === 0) {
        const news = new Promise<void>((resolve) => (wake = resolve))
        request.resume()
        await news
      } else {
        const response = waiting
        waiting = []
        yield toRows(client.processResponse({ response }))
      }
    }
  } finally {
    isReading = false
    await endOnServer()
  }
}

function assertKnownClient({ _assignBindings, processResponse }: Partial<IKnexClient>): void {
  if (typeof _assignBindings !== 'function' || typeof processResponse !== 'function') {
    throw new Error(
      'A stream does not support this version of knex: its SQL Server client has no _assignBindings() or processResponse(), ' +
        'so the query cannot be sent and its rows cannot be read'
    )
  }
}
