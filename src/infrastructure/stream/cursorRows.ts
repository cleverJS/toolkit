import type { TBatches } from './RowStream'

export const MAX_BATCH_ROWS = 1000
const BATCH_MS = 50
const MAX_GROWTH = 10

const FAST_FORWARD_WITH_PARAMETERS = 0x1010
const READ_ONLY = 1
const FETCH_NEXT = 2

interface IStatement {
  sql: string
  parameters: readonly unknown[]
}

export interface ICursorConnection {
  run(sql: string, parameters?: readonly unknown[]): Promise<unknown>
  fetch(sql: string): Promise<{ received: number; rows: unknown[] }>
}

export interface ICursorSql {
  statusColumn?: string
  begin?: string
  open(name: string, query: IStatement): IStatement
  opened?(answer: unknown): void
  fetch(name: string, rows: number): string
  isLast(received: number, asked: number): boolean
  close(name: string): string
}

export function postgresCursor(isInTransaction: boolean): ICursorSql {
  const planForAllRows = 'set local cursor_tuple_fraction = 1'
  return {
    begin: isInTransaction ? planForAllRows : `begin; ${planForAllRows}`,
    open: (name, { sql, parameters }) => ({ sql: `declare ${name} no scroll cursor for ${sql}`, parameters }),
    fetch: (name, rows) => `fetch ${rows} from ${name}`,
    isLast: (received, asked) => received < asked,
    close: (name) => (isInTransaction ? `close ${name}` : 'commit'),
  }
}

export function mssqlCursor(): ICursorSql {
  let handle = 0
  return {
    statusColumn: 'ROWSTAT',
    open: (_name, { sql, parameters }) => {
      const names = parameters.map((_value, index) => `@${index + 1}`)
      const types = parameters.map((value, index) => `@${index + 1} ${mssqlTypeOf(value)}`).join(', ')
      const [query, declaration] = [`@${names.length + 1}`, `@${names.length + 2}`]
      const options = [query, FAST_FORWARD_WITH_PARAMETERS, READ_ONLY, '@rows output', declaration, ...names].join(', ')
      return {
        sql: `declare @handle int, @rows int; exec sp_cursoropen @handle output, ${options}; select @handle as handle`,
        parameters: [...parameters, sql, types],
      }
    },
    opened: (answer) => {
      handle = (answer as { rows: { handle: number }[] }).rows[0].handle
    },
    fetch: (_name, rows) => `exec sp_cursorfetch ${handle}, ${FETCH_NEXT}, 0, ${rows}`,
    isLast: (received) => received === 0,
    close: () => `exec sp_cursorclose ${handle}`,
  }
}

function mssqlTypeOf(value: unknown): string {
  if (typeof value === 'bigint' || Number.isInteger(value)) {
    return Number(value) < -(2 ** 31) || Number(value) >= 2 ** 31 ? 'bigint' : 'int'
  }
  if (typeof value === 'number') return 'float'
  if (typeof value === 'boolean') return 'bit'
  if (value instanceof Date) return 'datetime'
  if (Buffer.isBuffer(value)) return `varbinary(${sizeUpTo(8000, value.length)})`
  return `nvarchar(${sizeUpTo(4000, typeof value === 'string' ? value.length : 0)})`
}

function sizeUpTo(most: number, length: number): string {
  return length > most ? 'max' : String(Math.max(length, 1))
}

let cursors = 0

export async function* cursorRows(connection: ICursorConnection, sql: ICursorSql, query: IStatement): TBatches {
  const name = `toolkit_rows_${++cursors}`
  let hasFailed = false
  try {
    if (sql.begin) {
      await connection.run(sql.begin)
    }
    const open = sql.open(name, query)
    const answer = await connection.run(open.sql, open.parameters)
    sql.opened?.(answer)
    let size = 1
    let isLast = false
    while (!isLast) {
      const started = performance.now()
      const { received, rows } = await connection.fetch(sql.fetch(name, size))
      isLast = sql.isLast(received, size)
      size = nextSize(size, performance.now() - started)
      yield rows
    }
  } catch (error) {
    hasFailed = true
    throw error
  } finally {
    await connection.run(sql.close(name)).catch((error: unknown) => {
      if (!hasFailed) {
        throw error
      }
    })
  }
}

function nextSize(size: number, milliseconds: number): number {
  const fitting = Math.round((size * BATCH_MS) / Math.max(milliseconds, 1))
  return Math.max(1, Math.min(fitting, size * MAX_GROWTH, MAX_BATCH_ROWS))
}
