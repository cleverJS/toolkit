import type { from as pgCopyFrom } from 'pg-copy-streams'
import { Readable, Transform, Writable } from 'stream'
import { pipeline } from 'stream/promises'

import { hasOptionalPeer, loadOptionalPeer } from './optionalPeer'
import { assertNoSqlFragment } from './sqlFragment'
import { TableCache } from './TableCache'

/**
 * Shared core of the PostgreSQL `COPY ... FROM STDIN` strategies.
 * `PostgresBulkInsertStrategy` (knex) and `PostgresCopyBulkInsertStrategy`
 * (Mikro/Kysely) differ only in where their connection comes from. This module
 * is the single place that defines the format, so escaping fixes apply to both.
 */

const COPY_PACKAGE = 'pg-copy-streams'
const FEATURE = 'PostgreSQL COPY bulk insert'
const PIECE_SIZE = 65_536
const DEFAULT_MARKER = 'd'

const COLUMNS_SQL = `
  select a.attname as name,
    a.atthasdef or a.attidentity <> '' or t.typdefault is not null as has_default,
    coalesce(nullif(t.typbasetype, 0), t.oid) in ('json'::regtype, 'jsonb'::regtype) as is_json
  from pg_attribute a
  join pg_type t on t.oid = a.atttypid
  where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped`

interface IColumn {
  name: string
  has_default: boolean
  is_json: boolean
}

interface IField {
  key: string
  isJson: boolean
  missing: string
}

type TRow = Record<string, unknown>
type TPrepareValue = (value: unknown) => string | Buffer | null

export interface IPgSession {
  query: (sql: string, parameters: unknown[]) => Promise<{ rows: unknown[] }>
  send: (copy: Writable) => unknown
}

interface ICopyRows {
  table: string
  columns: PgColumns
  objectToDBmapping: Record<string, string>
  rows: Readable
  session: IPgSession
  valueAsSent?: (field: string, value: unknown) => unknown
}

let cachedCopyFrom: typeof pgCopyFrom | undefined

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-return */
const requireCopy = (): { from: typeof pgCopyFrom } => require('pg-copy-streams')
const requirePg = (): { prepareValue: TPrepareValue } => {
  require('pg')
  return require('pg/lib/utils')
}
/* eslint-enable @typescript-eslint/no-require-imports, @typescript-eslint/no-unsafe-return */

/**
 * Resolves `pg-copy-streams`' `from()` on first use.
 *
 * Both COPY strategies are re-exported by the `/knex` and `/mikro` barrels, so a
 * top-level value import would make this optional peer mandatory for every consumer
 * of those entries — including MSSQL-only ones that never run a COPY. See
 * `loadOptionalPeer`.
 */
export function copyFrom(): typeof pgCopyFrom {
  cachedCopyFrom ??= loadOptionalPeer(COPY_PACKAGE, FEATURE, requireCopy).from

  return cachedCopyFrom
}

export function isCopyInstalled(): boolean {
  return hasOptionalPeer(COPY_PACKAGE, requireCopy) && hasOptionalPeer('pg', requirePg)
}

/** Escapes a single SQL identifier by quoting and doubling embedded double-quotes. */
export function escapePgIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * Escapes a possibly schema-qualified name (`schema.table`) into
 * `"schema"."table"`. A bare `table` becomes `"table"`. The dot is treated as
 * the schema separator to match how Kysely and knex parse the same string —
 * `escapePgIdentifier('public.users')` alone would yield `"public.users"`, one
 * identifier literally named `public.users`, so COPY would target the wrong
 * (default-schema) relation.
 */
export function escapePgQualifiedName(name: string): string {
  return name
    .split('.')
    .map((part) => escapePgIdentifier(part.trim()))
    .join('.')
}

/** Builds the `COPY <table> (<columns>) FROM STDIN` statement. Its marker for a default needs PostgreSQL 16 or later. */
export function buildCopyFromStdinSql(table: string, columns: string[]): string {
  const names = columns.map(escapePgIdentifier).join(', ')
  return `COPY ${escapePgQualifiedName(table)} (${names}) FROM STDIN WITH (FORMAT csv, DELIMITER E'\\t', DEFAULT '${DEFAULT_MARKER}')`
}

export class PgColumns {
  readonly #tables = new TableCache<Map<string, IColumn>>()

  public read(table: string, query: IPgSession['query']): Promise<Map<string, IColumn>> {
    return this.#tables.read(table, async () => {
      const { rows } = await query(COLUMNS_SQL, [escapePgQualifiedName(table)])
      return new Map((rows as IColumn[]).map((column) => [column.name, column]))
    })
  }
}

export async function copyRows({ table, columns, objectToDBmapping, rows, session, valueAsSent }: ICopyRows): Promise<number> {
  const known = await columns.read(table, session.query)
  const fields = Object.entries(objectToDBmapping).map(([key, name]): IField => {
    const column = known.get(name)
    return { key, isJson: Boolean(column?.is_json), missing: column?.has_default ? DEFAULT_MARKER : '' }
  })
  const { prepareValue } = loadOptionalPeer('pg', FEATURE, requirePg)
  const copy = copyFrom()(buildCopyFromStdinSql(table, Object.values(objectToDBmapping)))
  const fieldOf = (row: TRow, { key, isJson, missing }: IField): string => {
    const given = Object.hasOwn(row, key) ? row[key] : undefined
    assertNoSqlFragment(key, given)
    const value = valueAsSent ? valueAsSent(key, given) : given
    if (value === undefined) {
      return missing
    }
    return quoted(prepareValue(isJson && Array.isArray(value) ? JSON.stringify(value) : value))
  }

  let count = 0
  await session.send(copy)
  await pipeline(
    rows,
    createTabRowTransform((row) => {
      count += 1
      return fields.map((field) => fieldOf(row, field)).join('\t')
    }),
    copy
  )
  return count
}

/**
 * Creates a Transform that passes the lines of the rows on in pieces of about
 * 64 KB. Rows that are in memory already would keep the event loop busy to the
 * last one, so each piece gives it a turn.
 */
function createTabRowTransform(lineOf: (row: TRow) => string): Transform {
  let piece = ''

  return new Transform({
    writableObjectMode: true,
    transform(row: TRow, _encoding, callback) {
      try {
        piece += `${lineOf(row)}\n`
      } catch (error) {
        callback(error as Error)
        return
      }
      if (piece.length < PIECE_SIZE) {
        callback()
        return
      }
      const full = piece
      piece = ''
      setImmediate(callback, null, full)
    },
    flush(callback) {
      callback(null, piece)
    },
  })
}

/** Every text is quoted, so no text can be read as NULL, as a marker or as the end of the data. */
function quoted(value: string | Buffer | null): string {
  if (value === null) return ''
  if (typeof value !== 'string') return `\\x${value.toString('hex')}`
  return `"${value.includes('"') ? value.replaceAll('"', '""') : value}"`
}
