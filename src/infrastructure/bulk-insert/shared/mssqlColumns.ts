import type { IMssqlColumnDescriptor, ITediousColumnOptions } from '../knex/mssql/MssqlSchemaInspector'
import { resolveTediousDataType } from '../knex/mssql/sqlTypeMap'

export interface IMssqlColumnRow {
  name: string
  data_type: string
  is_nullable: number | boolean
  is_identity: number | boolean
  is_computed: number | boolean
  default_object_id: number
  max_length: number
  precision: number
  scale: number
}

const VARIABLE_LENGTH_TYPES = new Set(['char', 'nchar', 'varchar', 'nvarchar', 'binary', 'varbinary'])
const WIDE_CHAR_TYPES = new Set(['nchar', 'nvarchar'])
const DECIMAL_TYPES = new Set(['decimal', 'numeric'])

/**
 * `OBJECT_ID` finds the table that a statement with the same name hits, and no
 * row comes back when there is none. `TYPE_NAME(system_type_id)` gives the base
 * type, also for an alias type.
 */
export function mssqlColumnsSql(parameter: string): string {
  return `
    SELECT
      c.name AS name,
      COALESCE(TYPE_NAME(c.system_type_id), TYPE_NAME(c.user_type_id)) AS data_type,
      c.is_nullable AS is_nullable,
      c.is_identity AS is_identity,
      c.is_computed AS is_computed,
      c.default_object_id AS default_object_id,
      c.max_length AS max_length,
      c.precision AS [precision],
      c.scale AS scale
    FROM sys.columns c
    WHERE c.object_id = OBJECT_ID(${parameter})
    ORDER BY c.column_id
  `
}

/** Most databases compare names without case. In a case-sensitive one, the exact name decides between two columns. */
export function columnFinder<T extends { name: string }>(columns: T[]): (name: string) => T | undefined {
  const byName = new Map(columns.map((column) => [column.name, column]))
  const byLowerName = new Map(columns.map((column) => [column.name.toLowerCase(), column]))
  return (name) => byName.get(name) ?? byLowerName.get(name.toLowerCase())
}

export function quotedMssqlName(table: string): string {
  return table
    .split('.')
    .map((part) => part.trim() && `[${part.trim().replaceAll(']', ']]')}]`)
    .join('.')
}

export function quotedUnlessQuoted(table: string): string {
  return /["[]/.test(table) ? table : quotedMssqlName(table)
}

export function existingColumns(rows: IMssqlColumnRow[], table: string, inspector: string): IMssqlColumnRow[] {
  if (rows.length === 0) {
    throw new Error(
      `${inspector}: OBJECT_ID('${table}') resolved no columns — the table does not exist or the name is not resolvable. Use a schema-qualified name like "dbo.MyTable" or "[onboarding].[MyTable]".`
    )
  }
  return rows
}

export function describeMssqlColumns(rows: IMssqlColumnRow[]): IMssqlColumnDescriptor[] {
  return rows.map((row) => ({
    name: row.name,
    get type() {
      return resolveTediousDataType(row.data_type)
    },
    options: optionsOfMssqlColumn(row),
    isIdentity: Boolean(row.is_identity),
    isComputed: Boolean(row.is_computed),
    hasDefault: Boolean(row.default_object_id),
  }))
}

export function optionsOfMssqlColumn(row: IMssqlColumnRow): ITediousColumnOptions {
  const options: ITediousColumnOptions = { nullable: Boolean(row.is_nullable) }
  const dataType = row.data_type.trim().toLowerCase()

  if (VARIABLE_LENGTH_TYPES.has(dataType)) {
    // sys.columns.max_length is in BYTES; -1 means MAX (→ Infinity for tedious).
    // nchar/nvarchar store 2 bytes per char, so halve to recover the char length.
    if (row.max_length === -1) {
      options.length = Infinity
    } else {
      options.length = WIDE_CHAR_TYPES.has(dataType) ? row.max_length / 2 : row.max_length
    }
  }

  if (DECIMAL_TYPES.has(dataType)) {
    options.precision = Number(row.precision)
    options.scale = Number(row.scale)
  }

  return options
}
