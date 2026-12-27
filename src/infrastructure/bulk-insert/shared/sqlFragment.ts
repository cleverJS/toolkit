import { refusedFields } from './sameFields'

export function isSqlFragment(value: unknown): boolean {
  return typeof value === 'object' && typeof (value as { toOperationNode?: unknown } | null)?.toOperationNode === 'function'
}

export function refusedFragment(field: string): Error {
  return refusedFields(`This bulkInsert() cannot run the SQL fragment in the field "${field}"`, 'Give a value.')
}

export function assertNoSqlFragment(field: string, value: unknown): void {
  if (isSqlFragment(value)) {
    throw refusedFragment(field)
  }
}
