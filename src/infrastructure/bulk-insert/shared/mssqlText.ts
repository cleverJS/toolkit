import type { TediousDataType } from '../knex/mssql/sqlTypeMap'

import type { ILoadedColumn } from './mssqlBulkLoad'
import { IMssqlColumnRow, optionsOfMssqlColumn } from './mssqlColumns'

export interface ITextTypes {
  text: TediousDataType
  bytes: TediousDataType
}

const LONGEST_TEXT = 4000
const MOST_BYTES = 8000
const DIGITS_OF_A_DOUBLE = 17
const WITHOUT_EXPONENT = { useGrouping: false, maximumFractionDigits: 100 }

const BINARY_TYPES = new Set(['binary', 'varbinary', 'image'])
const LARGE_TYPES = new Set(['text', 'ntext', 'image'])
const FLOAT_TYPES = new Set(['float', 'real'])
const EXACT_TYPES = new Set(['decimal', 'numeric', 'money', 'smallmoney'])

/** SQL Server converts the text itself, as in an INSERT, so no value passes through the number and date types of tedious. */
export function textColumn(column: IMssqlColumnRow, { text, bytes }: ITextTypes): ILoadedColumn {
  const { data_type: type, max_length } = column
  const isBinary = BINARY_TYPES.has(type)
  const longest = isBinary ? MOST_BYTES : LONGEST_TEXT
  const { length = longest, nullable } = optionsOfMssqlColumn(column)
  const isLarge = length > longest || max_length === -1 || LARGE_TYPES.has(type)

  return {
    name: column.name,
    type: isBinary ? bytes : text,
    options: { nullable, length: isLarge ? Infinity : longest },
    isIdentity: Boolean(column.is_identity),
    isComputed: Boolean(column.is_computed),
    hasDefault: Boolean(column.is_identity) || Boolean(column.default_object_id),
    encode: (value) => asText(value, type),
  }
}

function asText(value: unknown, type: string): unknown {
  switch (typeof value) {
    case 'number':
      return numberAsText(value, type)
    case 'bigint':
      return String(value)
    case 'boolean':
      return value ? '1' : '0'
    default:
      return value instanceof Date ? value.toISOString().slice(0, -1) : value
  }
}

function numberAsText(value: number, type: string): string {
  if (FLOAT_TYPES.has(type)) {
    return value.toExponential(DIGITS_OF_A_DOUBLE - 1)
  }
  const text = String(value)
  return EXACT_TYPES.has(type) && text.includes('e') ? value.toLocaleString('en-US', WITHOUT_EXPONENT) : text
}
