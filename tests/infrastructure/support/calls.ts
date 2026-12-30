import { Condition, ConditionBuilder, SqlDialect } from '@cleverjs/condition-builder'
import { PassThrough, Readable } from 'stream'
import { setFlagsFromString } from 'v8'
import { vi } from 'vitest'
import { runInNewContext } from 'vm'

export { gate } from '../../../src/infrastructure/stream/gate'

export function itemsStream<T>(rows: object[]): PassThrough & AsyncIterable<T> {
  const stream = new PassThrough({ objectMode: true })
  for (const row of rows) {
    stream.write(row)
  }
  stream.end()
  return stream as PassThrough & AsyncIterable<T>
}

function* codesThenFailing(count: number, failure: Error): Generator<{ code: string }> {
  for (let row = 1; row <= count; row++) {
    yield { code: `b${row}` }
  }
  throw failure
}

export function itemsStreamFailingAfter<T>(count: number, failure: Error): PassThrough & AsyncIterable<T> {
  return Readable.from(codesThenFailing(count, failure)) as unknown as PassThrough & AsyncIterable<T>
}

export function numberedItems(prefix: string, count: number): { code: string }[] {
  return Array.from({ length: count }, (_value, index) => ({ code: `${prefix}${index}` }))
}

export type TRowsDatabase = 'postgresql' | 'mssql'

export function dialectOf(database: TRowsDatabase): SqlDialect {
  return database === 'mssql' ? 'mssql' : 'postgres'
}

export interface IUnreadRowFailure {
  value: string
  firstError: Record<string, unknown>
}

export function failingRowOn(database: TRowsDatabase): IUnreadRowFailure {
  return database === 'mssql'
    ? { value: "cast(case when n = 150 then 'x' else cast(n as varchar(10)) end as int)", firstError: { number: 245 } }
    : { value: '1 / (n - 150)', firstError: { code: '22012' } }
}

export const noFailingRow = '1 / (n + 1)'

export function createRowsViewSql(database: TRowsDatabase, view: string, value: string, count: number): string {
  const numbers =
    database === 'mssql'
      ? `(select top ${count} cast(row_number() over (order by (select null)) as int) as n from sys.all_objects a cross join sys.all_objects b) numbers`
      : `generate_series(1, ${count}) n`
  return `create view ${view} as select n as id, ${value} as x from ${numbers}`
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export function isSqlServerConfigured(): boolean {
  return process.env.MSSQL_HOST !== undefined && process.env.MSSQL_HOST !== ''
}

export async function settledWithin<T>(milliseconds: number, pending: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${milliseconds} ms`)), milliseconds)
  })
  try {
    return await Promise.race([pending, timeout])
  } finally {
    clearTimeout(timer)
  }
}

export async function collectGarbage(): Promise<void> {
  setFlagsFromString('--expose-gc')
  const collect = runInNewContext('gc') as () => void
  await new Promise(setImmediate)
  collect()
  await new Promise(setImmediate)
}

export function watchTimers(milliseconds: number): () => { made: number; cleared: number } {
  const setting = vi.spyOn(globalThis, 'setTimeout')
  const clearing = vi.spyOn(globalThis, 'clearTimeout')
  return () => {
    const isWatched = (_result: unknown, index: number): boolean => setting.mock.calls[index][1] === milliseconds
    const made = setting.mock.results.filter(isWatched).map(({ value }) => value as unknown)
    const cleared = new Set<unknown>(clearing.mock.calls.map(([timer]) => timer))
    return { made: made.length, cleared: made.filter((timer) => cleared.has(timer)).length }
  }
}

export function where(fields: Record<string, string | number>): Condition {
  return ConditionBuilder.create(fields).build()
}

export async function firstRowOf<T>(stream: AsyncIterable<T>): Promise<T | undefined> {
  for await (const row of stream) {
    return row
  }
  return undefined
}

export async function askForSecondRow(stream: AsyncIterable<unknown>): Promise<void> {
  const reader = stream[Symbol.asyncIterator]()
  await reader.next()
  void caught(reader.next())
  await Promise.resolve()
}

export async function firstRowsOf<T>(stream: AsyncIterable<T>, count: number): Promise<T[]> {
  const rows: T[] = []
  for await (const row of stream) {
    rows.push(row)
    if (rows.length >= count) {
      break
    }
  }
  return rows
}

export async function forEachRow<T>(stream: AsyncIterable<T>, visit: (row: T) => Promise<unknown>): Promise<void> {
  for await (const row of stream) {
    await visit(row)
  }
}

export async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const rows: unknown[] = []
  for await (const row of stream) {
    rows.push(row)
  }
  return rows
}

export async function outcomeOf(pending: Promise<unknown>): Promise<string> {
  try {
    await pending
    return 'ok'
  } catch (error) {
    return error instanceof Error ? error.name : typeof error
  }
}

export async function caught(pending: Promise<unknown>): Promise<void> {
  await outcomeOf(pending)
}

export async function rejectionOf(pending: Promise<unknown>): Promise<Error> {
  try {
    await pending
  } catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}
