import { CompiledQuery, type Kysely } from 'kysely'
import { randomUUID } from 'node:crypto'

import type { TediousDataType } from '../knex/mssql/sqlTypeMap'
import type { ITediousConnection } from '../shared/mssqlBulkLoad'
import type { ITextTypes } from '../shared/mssqlText'

type TLoad = (connection: ITediousConnection, types: ITextTypes) => Promise<number>

interface IRequest {
  parameters?: { type?: TediousDataType; value: unknown }[]
}

interface IConnection extends ITediousConnection {
  execSql(request: IRequest, ...rest: unknown[]): void
}

const HARMLESS_SQL = 'select 1 as bulk_load where 1 = 0'
const waiting = new Map<unknown, TLoad>()

/**
 * Lets `MikroRepository.bulkInsert()` use BulkLoad on the connections of
 * MikroORM on SQL Server. Set it in the configuration of MikroORM:
 * `onCreateConnection: allowBulkLoad`. It does nothing on another database.
 */
export function allowBulkLoad(connection: unknown): Promise<void> {
  const tedious = connection as IConnection
  if (typeof tedious.execSql !== 'function') {
    return Promise.resolve()
  }
  const execSql = tedious.execSql.bind(tedious) as IConnection['execSql']
  tedious.execSql = (request, ...rest) => {
    const [token, bytes] = request.parameters ?? []
    const [text, binary] = [token?.type, bytes?.type]
    const load = waiting.get(token?.value)
    const answer = (): void => execSql(request, ...rest)
    if (load && text?.name === 'NVarChar' && binary?.name === 'VarBinary') {
      waiting.delete(token.value)
      load(tedious, { text, bytes: binary }).then(answer, answer)
    } else {
      answer()
    }
  }
  return Promise.resolve()
}

/**
 * Runs `load` on the connection that Kysely gives a query, so in a transaction
 * on its connection. Without `allowBulkLoad` the query goes to the server, does
 * nothing there, and the result is `undefined`.
 */
export async function loadThrough(kysely: Kysely<any>, load: TLoad): Promise<number | undefined> {
  const token = randomUUID()
  let loading: Promise<number> | undefined
  waiting.set(token, (...args) => (loading = load(...args)))
  try {
    await kysely.executeQuery(CompiledQuery.raw(HARMLESS_SQL, [token, Buffer.alloc(1)]))
  } catch (error) {
    if (!loading) {
      throw error
    }
  } finally {
    waiting.delete(token)
  }
  return loading
}
