import { refusedFields } from './sameFields'

export type TValueAsSent = (field: string, value: unknown) => unknown

export function isSqlFragment(value: unknown): boolean {
  return typeof value === 'object' && typeof (value as { toOperationNode?: unknown } | null)?.toOperationNode === 'function'
}

export function refusedFragment(field: string): Error {
  return refusedFields(`This bulkInsert() cannot run the SQL fragment in the field "${field}"`, 'Give a value.')
}

export function valueToSend(row: unknown, field: string, valueAsSent?: TValueAsSent): unknown {
  const given = Object.hasOwn(row as object, field) ? (row as Record<string, unknown>)[field] : undefined
  if (isSqlFragment(given)) {
    throw refusedFragment(field)
  }
  return valueAsSent ? valueAsSent(field, given) : given
}
