import { LockNotGrantedError } from './scope/LockNotGrantedError'
import { TransactionRolledBackError } from './scope/TransactionRolledBackError'

interface IDriverError extends Error {
  code?: unknown
  number?: unknown
  constraint?: unknown
}

const MSSQL_SERVER_ERROR = 'EREQUEST'
const MSSQL_AFTER_CONSTRAINT = / The duplicate key value is | The conflict occurred in /
const MSSQL_QUOTED_NAME = /"[^"]*"|'[^'\s]*'|\[[^[\]]*\]/g

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  return anyDriverError(error, (e) => (hasCode(e, '23505') || hasNumber(e, 2601, 2627)) && concerns(e, constraint))
}

export function isForeignKeyViolation(error: unknown, constraint?: string): boolean {
  return anyDriverError(error, (e) => (hasCode(e, '23503', '23001') || isMssqlForeignKeyViolation(e)) && concerns(e, constraint))
}

export function isDeadlock(error: unknown): boolean {
  return anyDriverError(
    error,
    (e) => hasCode(e, '40P01', '40001') || hasNumber(e, 1205) || (e instanceof LockNotGrantedError && e.reason === 'deadlock')
  )
}

export function isLockTimeout(error: unknown): boolean {
  return anyDriverError(error, (e) => hasCode(e, '55P03') || hasNumber(e, 1222) || (e instanceof LockNotGrantedError && e.reason === 'timeout'))
}

function anyDriverError(error: unknown, matches: (error: IDriverError) => boolean): boolean {
  try {
    return errorsIn(error).some(matches)
  } catch {
    return false
  }
}

function errorsIn(error: unknown): IDriverError[] {
  const found = new Set<unknown>([error])
  for (const item of found) {
    for (const inner of wrappedIn(item)) {
      found.add(inner)
    }
  }
  return [...found].filter((item) => item instanceof Error)
}

function wrappedIn(error: unknown): unknown[] {
  if (Array.isArray(error)) {
    return error
  }
  if (error instanceof AggregateError) {
    return error.errors
  }
  if (error instanceof TransactionRolledBackError || error instanceof LockNotGrantedError) {
    return [error.cause]
  }
  return []
}

function hasCode(error: IDriverError, ...codes: string[]): boolean {
  return codes.includes(error.code as string)
}

function hasNumber(error: IDriverError, ...numbers: number[]): boolean {
  return error.code === MSSQL_SERVER_ERROR && numbers.includes(error.number as number)
}

function isMssqlForeignKeyViolation(error: IDriverError): boolean {
  return hasNumber(error, 547) && !/\bCHECK\b/.test(error.message.replace(MSSQL_QUOTED_NAME, ''))
}

function concerns(error: IDriverError, constraint: string | undefined): boolean {
  if (constraint === undefined) {
    return true
  }
  if (error.code !== MSSQL_SERVER_ERROR) {
    return error.constraint === constraint
  }
  const [message] = error.message.split(MSSQL_AFTER_CONSTRAINT)
  return message.includes(`'${constraint}'`) || message.includes(`"${constraint}"`)
}
