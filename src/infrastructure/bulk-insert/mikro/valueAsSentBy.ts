import { EntityMetadata, EntityProperty, isRaw, JsonType, Platform } from '@mikro-orm/core'

import { isSqlFragment, refusedFragment } from '../shared/sqlFragment'

import type { IMikroBulkInsertContext } from './IMikroBulkInsertStrategy'

export function valueAsSentBy(platform: Platform, meta: EntityMetadata): NonNullable<IMikroBulkInsertContext['valueAsSent']> {
  const properties = meta.properties as Record<string, EntityProperty | undefined>

  return (field, value) => {
    if (value === null) {
      return properties[field]?.autoincrement ? undefined : null
    }
    if (typeof value !== 'object') {
      return value
    }
    if (value instanceof Date) {
      return String(platform.escape(value)).replaceAll("'", '')
    }
    if (isRaw(value)) {
      throw refusedFragment(field)
    }
    const isJson = properties[field]?.customType instanceof JsonType && !isSqlFragment(value)
    return isJson ? JSON.stringify(value) : value
  }
}
