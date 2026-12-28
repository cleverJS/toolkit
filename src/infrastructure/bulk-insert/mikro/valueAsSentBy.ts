import {
  ArrayType,
  EntityMetadata,
  EntityProperty,
  EnumArrayType,
  isRaw,
  JsonType,
  Platform,
  StringType,
  TextType,
  Type,
  types,
} from '@mikro-orm/core'

import { refusedFields } from '../shared/sameFields'
import { isSqlFragment, refusedFragment } from '../shared/sqlFragment'

import type { IMikroBulkInsertContext } from './IMikroBulkInsertStrategy'

const TYPES_OF_MIKRO_ORM = new Set<unknown>(Object.values(types))

export function dateAsText(platform: Platform, date: Date): string {
  return String(platform.escape(date)).replaceAll("'", '')
}

export function valueAsSentBy(platform: Platform, meta: EntityMetadata): NonNullable<IMikroBulkInsertContext['valueAsSent']> {
  const properties = meta.properties as Record<string, EntityProperty | undefined>

  return (field, value) => {
    const { autoincrement, customType } = properties[field] ?? {}
    if (value === null) {
      return autoincrement ? undefined : null
    }
    if (value === undefined || isSqlFragment(value)) {
      return value
    }
    if (isRaw(value)) {
      throw refusedFragment(field)
    }
    return convertedBy(customType, field, value, platform)
  }
}

function convertedBy(type: Type<unknown> | undefined, field: string, value: unknown, platform: Platform): unknown {
  if (type instanceof JsonType) {
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  if (value instanceof Date) {
    return dateAsText(platform, value)
  }
  if (!type || !TYPES_OF_MIKRO_ORM.has(type.constructor)) {
    return value
  }
  if (type instanceof ArrayType && Array.isArray(value)) {
    const databaseHasArrays = platform.getArrayDeclarationSQL().endsWith('[]')
    return databaseHasArrays ? value : arrayAsText(type, field, value, platform)
  }
  const isText = typeof value === 'string' && (type instanceof StringType || type instanceof TextType)
  return isText ? type.convertToDatabaseValue(value) : value
}

function arrayAsText(type: Type<unknown>, field: string, items: unknown[], platform: Platform): unknown {
  if (items.some((item) => typeof item === 'object' && item !== null)) {
    throw refusedFields(`bulkInsert() cannot store the array in the field "${field}": it holds an object`, 'Declare the property as json.')
  }
  return type instanceof EnumArrayType ? type.convertToDatabaseValue(items, platform) : platform.marshallArray(items as string[])
}
