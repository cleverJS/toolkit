import type { CompiledQuery, Kysely, KyselyPlugin, QueryResult } from 'kysely'

import { detectKyselyDialect } from '../bulk-insert/mikro/detectKyselyDialect'

import { cursorRows, ICursorConnection, mssqlCursor, postgresCursor } from './cursorRows'
import { gate } from './gate'
import type { TReadBatches } from './RowStream'

type TAnyKysely = Kysely<any>

interface ISelect<R> {
  readonly isSelectQueryBuilder: true
  compile(): CompiledQuery
  execute(): Promise<R[]>
}

interface IRaw<R> {
  readonly isRawBuilder: true
  compile(db: TAnyKysely): CompiledQuery
  execute(db: TAnyKysely): Promise<{ rows: R[] }>
}

export type TKyselyRead<R> = ISelect<R> | IRaw<R>

const DELETED_SINCE_OPEN = 2

export function compileKyselyRead(kysely: TAnyKysely, query: unknown): CompiledQuery {
  const read = query as Partial<ISelect<unknown> & IRaw<unknown>> | null | undefined
  if ((read?.isSelectQueryBuilder !== true && read?.isRawBuilder !== true) || !read.compile) {
    throw new Error('MikroConnectionScope.stream() takes a Kysely select or raw `sql` query, not run yet')
  }
  return read.compile(kysely)
}

export function kyselyRows(kysely: TAnyKysely, query: CompiledQuery): TReadBatches | undefined {
  const dialect = detectKyselyDialect(kysely)
  if (dialect !== 'postgres' && dialect !== 'mssql') {
    return undefined
  }
  const cursor = dialect === 'mssql' ? mssqlCursor() : postgresCursor(kysely.isTransaction)
  return async function* ({ mayStart }) {
    const { connection, release } = kysely.isTransaction ? { connection: kysely, release: undefined } : await takeConnection(kysely)
    try {
      if (mayStart()) {
        yield* cursorRows(cursorConnection(connection, query, cursor.statusColumn), cursor, query)
      }
    } finally {
      await release?.()
    }
  }
}

async function takeConnection(kysely: TAnyKysely): Promise<{ connection: TAnyKysely; release: () => Promise<void> }> {
  const { opened: held, open: giveBack } = gate()
  let returned = held
  const connection = await new Promise<TAnyKysely>((resolve, reject) => {
    returned = kysely.connection().execute((own) => {
      resolve(own)
      return held
    })
    returned.catch(reject)
  })
  return {
    connection,
    release: () => {
      giveBack()
      return returned
    },
  }
}

function cursorConnection(kysely: TAnyKysely, query: CompiledQuery, statusColumn: string | undefined): ICursorConnection {
  let received = 0
  const rowsAsSent: KyselyPlugin = {
    transformQuery: ({ node }) => node,
    transformResult: ({ result }) => {
      received = result.rows.length
      return Promise.resolve(statusColumn ? withoutStatus(result, statusColumn) : result)
    },
  }
  const plain = kysely.withoutPlugins()
  const fetching = kysely.getExecutor().withPluginAtFront(rowsAsSent)
  const statement = (sql: string, parameters: readonly unknown[] = []): CompiledQuery => ({ ...query, sql, parameters })
  return {
    run: (sql, parameters) => plain.executeQuery(statement(sql, parameters)).catch(throwFirstError),
    fetch: async (sql) => {
      const { rows } = await fetching.executeQuery(statement(sql))
      return { received, rows }
    },
  }
}

function throwFirstError(errors: unknown): never {
  throw Array.isArray(errors) ? errors[0] : errors
}

function withoutStatus<R>(result: QueryResult<R>, column: string): QueryResult<R> {
  const rows: R[] = []
  for (const row of result.rows) {
    const { [column]: status, ...own } = row as Record<string, unknown>
    if (status !== DELETED_SINCE_OPEN) {
      rows.push(own as R)
    }
  }
  return { ...result, rows }
}
