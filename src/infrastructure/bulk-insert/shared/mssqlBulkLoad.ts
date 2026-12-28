import { PassThrough, pipeline, Transform } from 'stream'

import { peekAndReplayStream, unlessEmpty } from '../../../utils/helpers/streams'
import { IMssqlColumnDescriptor } from '../knex/mssql/MssqlSchemaInspector'
import type { TediousDataType } from '../knex/mssql/sqlTypeMap'

import { columnFinder, quotedUnlessQuoted } from './mssqlColumns'
import { refusedFields } from './sameFields'
import { TValueAsSent, valueToSend } from './sqlFragment'

/**
 * Shared core of the MSSQL BulkLoad strategies. `MssqlBulkInsertStrategy`
 * (knex) and `MssqlBulkLoadBulkInsertStrategy` (Mikro/Kysely) differ only in
 * how they acquire/release the tedious connection and discover the schema —
 * the BulkLoad execution, row serialization, and column selection are
 * identical and live here so fixes apply to both paths at once.
 *
 * All tedious types are declared structurally to keep `tedious` an optional
 * peer dependency at the type level.
 */

/** Structural subset of `tedious.BulkLoad`. */
export interface ITediousBulkLoad {
  setTimeout(ms: number): void
  addColumn(name: string, type: unknown, options: unknown): void
}

/** Structural subset of `tedious.Connection` — only the BulkLoad-related members. */
export interface ITediousConnection {
  newBulkLoad(table: string, options: unknown, callback: (err: Error | null | undefined, rowCount?: number) => void): ITediousBulkLoad
  execBulkLoad(bulkLoad: ITediousBulkLoad, rows: AsyncIterable<unknown> | Iterable<unknown>): void
  close?(): void
  state?: { name?: string }
}

interface ITransactionConnection extends ITediousConnection {
  readonly inTransaction?: boolean
  saveTransaction?(callback: (error?: (Error & { number?: number }) | null) => void, name: string): void
}

/** tedious BulkLoad behavior flags — see `Options` in `tedious/lib/bulk-load.d.ts`. */
export interface IMssqlBulkLoadFlags {
  checkConstraints?: boolean
  fireTriggers?: boolean
  keepNulls?: boolean
  lockTable?: boolean
  order?: Record<string, 'ASC' | 'DESC'>
}

export interface ILoadedColumn extends IMssqlColumnDescriptor {
  /** Turns a value into what `type` takes. */
  encode?: (value: unknown) => unknown
}

interface IBulkLoadOptions {
  /** BulkLoad request timeout in ms. `0` means no limit. Leave it out to use the connection's `requestTimeout`. */
  timeout?: number
  bulkOptions?: IMssqlBulkLoadFlags
  valueAsSent?: TValueAsSent
}

export interface IRunBulkLoadArgs<T> extends IBulkLoadOptions {
  connection: ITediousConnection
  table: string
  stream: PassThrough & AsyncIterable<T>
  fields: ILoadedField[]
}

interface IPrepareBulkLoadArgs<T> extends IBulkLoadOptions {
  /** Prefixes error messages so failures point at the strategy in use. */
  strategy: string
  table: string
  stream: PassThrough & AsyncIterable<T>
  objectToDBmapping: Record<string, string>
  readSchema: () => ILoadedColumn[] | Promise<ILoadedColumn[]>
  /** Leave the values for identity and computed columns out without an error. */
  dropsGenerated: boolean
}

interface ILoadedField {
  key: string
  column: ILoadedColumn
  mayHaveDefault: boolean
  isLeftOut: boolean
}

interface IFieldsOfFirstRow extends IBulkLoadOptions {
  first: unknown
  columns: ILoadedColumn[]
  objectToDBmapping: Record<string, string>
}

type TWritingType = TediousDataType & { writeValue?: (...args: unknown[]) => unknown }

export const ABORT_ANSWER_MS = 15_000
const INVALID_COLUMN_LENGTH = 4815
const TRANSACTION_IS_GONE = 3971
const SAVEPOINT_AFTER_FAILED_LOAD = 'after_failed_load'
const ROWS_PER_TURN = 250
const TIME_TYPES = new Set(['DateTime2', 'DateTimeOffset', 'Time'])
const FULL_TIME_SCALE = 7

/**
 * Normalises a table name into a schema-cache key: strips brackets so
 * 'dbo.Foo', '[dbo].[Foo]', and '[Foo]' collapse to the same key. MSSQL
 * identifiers are case-insensitive under default collation — lowercase to match.
 */
export function normaliseTableKey(table: string): string {
  return table.toLowerCase().replace(/\[/g, '').replace(/\]/g, '').trim()
}

/**
 * Everything of a BulkLoad that does not need its connection yet. Gives the
 * function that runs it, or `undefined` for a stream without rows, because the
 * server rejects an empty payload with "premature end-of-message".
 */
export async function prepareBulkLoad<T>(args: IPrepareBulkLoadArgs<T>): Promise<((connection: ITediousConnection) => Promise<number>) | undefined> {
  const { strategy, table, stream, objectToDBmapping, readSchema, dropsGenerated, ...options } = args
  const peeked = await unlessEmpty(peekAndReplayStream<T>(stream))
  if (!peeked) {
    return undefined
  }
  const found = findColumns(await readSchema(), objectToDBmapping, strategy)
  const writable = dropsGenerated ? found.filter(({ isIdentity, isComputed }) => !isIdentity && !isComputed) : found
  const columns = writable.map((column) => ({ ...column, type: column.type }))
  if (columns.length === 0) {
    throw new Error(
      `${strategy}: no insertable columns resolved for table "${table}". Verify that objectToDBmapping references existing, non-identity, non-computed columns.`
    )
  }
  const fields = fieldsToLoad({ first: peeked.first, columns, objectToDBmapping, ...options })
  const rows = peeked.replayStream as PassThrough & AsyncIterable<T>
  return (connection) => runBulkLoad({ connection, table, stream: rows, fields, ...options })
}

/**
 * Guards against a pool or a factory that gives a non-MSSQL or half-initialised
 * connection, which would fail only at the first `newBulkLoad` call.
 */
export function assertConnectionUsable(connection: ITediousConnection, strategy: string, source: string): void {
  if (typeof connection.newBulkLoad !== 'function' || typeof connection.execBulkLoad !== 'function') {
    throw new Error(`${strategy}: ${source} did not return a tedious-compatible connection.`)
  }
  const stateName = connection.state?.name
  if (stateName && stateName !== 'LoggedIn') {
    throw new Error(`${strategy}: tedious connection is not in LoggedIn state (actual: ${stateName}).`)
  }
}

/**
 * Most databases compare names without case; between two columns that differ
 * only in case the exact name decides.
 */
function findColumns(schema: ILoadedColumn[], objectToDBmapping: Record<string, string>, strategy: string): ILoadedColumn[] {
  const find = columnFinder(schema)
  const wanted = Object.values(objectToDBmapping)
  const missing = wanted.filter((name) => !find(name))
  if (missing.length > 0) {
    throw new Error(`${strategy}: columns not found in table schema: ${missing.join(', ')}`)
  }
  return [...new Set(wanted.map((name) => find(name)).filter((column) => column !== undefined))]
}

/**
 * Executes a tedious BulkLoad over the given connection, streaming rows from
 * `stream` (keyed by entity property names) mapped to DB column names.
 * Settles exactly once, and a failed load rejects with the first error seen
 * here. When the driver stops reading the rows, that is only an `AbortError`,
 * and the error of the completion callback replaces it. On failure the
 * upstream pipeline is torn down at once, so the producer doesn't keep
 * writing into a sink that nobody reads. An error of the source or of a row serialization rejects only when the BulkLoad completion callback
 * has fired: until then the request runs on the connection, and a rollback
 * sent on it would be refused. If the callback does not fire within `timeout`
 * after that error, or within `ABORT_ANSWER_MS` when that is longer, the
 * connection is closed and the promise rejects. A synchronous `execBulkLoad`
 * throw rejects at once, because no callback follows it.
 */
export function runBulkLoad<T>(args: IRunBulkLoadArgs<T>): Promise<number> {
  const { connection, table, stream, fields, valueAsSent, timeout, bulkOptions } = args
  const columns = [...new Set(fields.filter(({ isLeftOut }) => !isLeftOut).map(({ column }) => column))]

  return new Promise<number>((resolve, reject) => {
    let settled = false
    let failure: Error | undefined
    let abortTimer: NodeJS.Timeout | undefined
    let inputFailed = false
    let stoppedByDriver = false
    stream.once('error', () => {
      inputFailed = true
    })
    const rowStream = buildRowStream(stream, fields, valueAsSent)

    const fail = (err: unknown): void => {
      if (failure) return
      failure = err instanceof Error ? err : new Error(String(err))
      rowStream.destroy(failure)
      if (typeof stream.destroy === 'function') {
        stream.destroy(err instanceof Error ? err : undefined)
      }
    }

    const settle = (rowCount = 0): void => {
      if (settled) return
      settled = true
      clearTimeout(abortTimer)
      if (failure) {
        reject(failure)
      } else {
        resolve(rowCount)
      }
    }

    const abandonConnection = (): void => {
      connection.close?.()
      settle()
    }

    const bulkLoad = connection.newBulkLoad(quotedUnlessQuoted(table), { ...bulkOptions, keepNulls: keepsNulls(bulkOptions) }, (error, rowCount) => {
      if (error) {
        const reason = error.cause instanceof ColumnError ? error.cause : namingTooShortColumn(error, columns)
        fail(reason)
        if (stoppedByDriver) {
          failure = reason
        }
        closeIfTransactionIsGone(connection, settle)
        return
      }
      settle(rowCount)
    })

    if (typeof timeout === 'number') {
      bulkLoad.setTimeout(timeout)
    }

    for (const col of columns) {
      bulkLoad.addColumn(col.name, typeNamingColumn(col), optionsOf(col))
    }

    // Errors in the transform must surface as the bulk-insert rejection.
    // Without this, a bad row payload would emit on the rowStream and go
    // unhandled while BulkLoad keeps waiting for input.
    rowStream.on('error', (err: NodeJS.ErrnoException) => {
      if (settled || failure) return
      stoppedByDriver = !inputFailed && err.code === 'ABORT_ERR'
      fail(err)
      abortTimer = setTimeout(abandonConnection, Math.max(ABORT_ANSWER_MS, timeout ?? 0))
    })

    try {
      connection.execBulkLoad(bulkLoad, rowStream)
    } catch (err) {
      fail(err)
      settle()
    }
  })
}

class ColumnError extends Error {}

function closeIfTransactionIsGone(connection: ITransactionConnection, done: () => void): void {
  if (!connection.inTransaction || !connection.saveTransaction) {
    done()
    return
  }
  const closeOnError = (error?: (Error & { number?: number }) | null): void => {
    if (error?.number === TRANSACTION_IS_GONE) {
      connection.close?.()
    }
    done()
  }
  connection.saveTransaction(closeOnError, SAVEPOINT_AFTER_FAILED_LOAD)
}

function optionsOf({ type, options }: IMssqlColumnDescriptor): IMssqlColumnDescriptor['options'] {
  return TIME_TYPES.has(type.name) ? { scale: FULL_TIME_SCALE, ...options } : options
}

function keepsNulls(bulkOptions?: IMssqlBulkLoadFlags): boolean {
  return bulkOptions?.keepNulls ?? true
}

function fieldsToLoad({ first, columns, objectToDBmapping, bulkOptions, valueAsSent }: IFieldsOfFirstRow): ILoadedField[] {
  const find = columnFinder(columns)

  const fields = Object.entries(objectToDBmapping).flatMap(([key, name]) => {
    const column = find(name)
    if (!column) {
      return []
    }
    const mayHaveDefault = column.isIdentity || (keepsNulls(bulkOptions) && column.hasDefault !== false)
    const isLeftOut = mayHaveDefault && valueToSend(first, key, valueAsSent) === undefined
    if (column.isIdentity && !isLeftOut) {
      throw refusedFields(`BulkLoad cannot store a value for the identity column "${column.name}"`, 'Leave it out, or use insertMany().')
    }
    return [{ key, column, mayHaveDefault, isLeftOut }]
  })
  if (fields.every(({ isLeftOut }) => isLeftOut)) {
    throw refusedFields('The first row of bulkInsert() has undefined in every field', 'BulkLoad needs a value or null in at least one.')
  }
  return fields
}

function unlikeFirstRow(row: number, { key, column, isLeftOut }: ILoadedField): Error {
  const problem = isLeftOut
    ? `a value for the field "${key}", but the first row has undefined`
    : `undefined for the field "${key}", but the first row has a value`
  const reason = column.hasDefault ? 'Its column has a default' : 'The schema inspector does not say whether its column has a default'
  return refusedFields(`Row ${row} of bulkInsert() has ${problem}`, `${reason}, so give undefined in every row or in none.`)
}

function typeNamingColumn({ name, type, options }: IMssqlColumnDescriptor): TediousDataType {
  const { writeValue } = type as TWritingType
  const namingType: TWritingType = {
    ...type,
    validate: (...args): unknown => {
      try {
        return type.validate(...args)
      } catch (error) {
        throw refusedValue(name, error as Error)
      }
    },
  }
  const canOverflowWhenWritten = options.precision !== undefined
  if (canOverflowWhenWritten) {
    namingType.generateParameterData = function* (...args) {
      try {
        yield* type.generateParameterData(...args)
      } catch (error) {
        throw refusedValue(name, error as Error)
      }
    }
    if (writeValue) {
      namingType.writeValue = (...args) => {
        try {
          return writeValue.apply(type, args)
        } catch (error) {
          throw refusedValue(name, error as Error)
        }
      }
    }
  }
  return namingType
}

function refusedValue(column: string, reason: Error): Error {
  const messageShowsTheValue = reason.name === 'SyntaxError' || reason.name === 'RangeError'
  return messageShowsTheValue ? new ColumnError(`Column "${column}": Invalid number.`) : columnError(column, reason)
}

function namingTooShortColumn(error: Error & { number?: number }, columns: IMssqlColumnDescriptor[]): Error {
  const position = error.number === INVALID_COLUMN_LENGTH ? /\bcolid (\d+)/.exec(error.message)?.[1] : undefined
  const column = columns[Number(position) - 1] as IMssqlColumnDescriptor | undefined
  return column ? columnError(column.name, error) : error
}

function columnError(column: string, reason: Error): Error {
  return new ColumnError(`Column "${column}": ${reason.message}`, { cause: reason })
}

/**
 * Transforms the upstream entity stream into row objects keyed by DB column
 * name. Plain-object / array values are stringified — MSSQL has no native
 * JSON type, so callers store JSON in NVarChar columns and expect a string on
 * the wire. Binary payloads (Buffer / typed arrays) pass through unchanged
 * for VarBinary columns. With `keepNulls` the server stores each null, so a
 * column gets its default only when it is left out of the load, for all rows.
 * Rows that are in memory already would keep the event loop busy to the last
 * one, so it gets a turn every `ROWS_PER_TURN` rows.
 */
function buildRowStream<T>(stream: PassThrough & AsyncIterable<T>, fields: ILoadedField[], valueAsSent?: TValueAsSent): Transform {
  let count = 0

  const transformer = new Transform({
    objectMode: true,
    transform(chunk: T, _enc, callback) {
      count += 1
      const row: Record<string, unknown> = {}
      try {
        for (const field of fields) {
          const { key, column, mayHaveDefault, isLeftOut } = field
          const value = valueToSend(chunk, key, valueAsSent)
          if (mayHaveDefault && (value === undefined) !== isLeftOut) {
            throw unlikeFirstRow(count, field)
          }
          if (!isLeftOut) {
            const serialised = serialiseValue(value)
            row[column.name] = column.encode ? column.encode(serialised) : serialised
          }
        }
      } catch (err) {
        callback(err as Error)
        return
      }
      if (count % ROWS_PER_TURN === 0) {
        setImmediate(callback, null, row)
      } else {
        callback(null, row)
      }
    },
  })

  // pipeline (unlike .pipe) propagates source errors to the transformer, whose
  // 'error' listener in runBulkLoad fails the BulkLoad promise — otherwise a
  // source failure is an unhandled 'error' event and crashes the process.
  return pipeline(stream, transformer, () => {
    // Errors surface via the transformer's 'error' event; nothing to do here.
  })
}

function serialiseValue(value: unknown): unknown {
  if (value === undefined || value === null) return null
  if (value instanceof Date) return value
  // Binary payloads (VarBinary / Binary columns) must pass through to tedious
  // unchanged — JSON.stringify on a Buffer would produce `{"type":"Buffer",...}`.
  if (Buffer.isBuffer(value)) return value
  if (ArrayBuffer.isView(value)) return value
  if (typeof value === 'object') return JSON.stringify(value)
  return value
}
