import { describe, expect, it } from 'vitest'

import { isDeadlock, isForeignKeyViolation, isLockTimeout, isUniqueViolation, LockNotGrantedError, TransactionRolledBackError } from '../../src'

function driverError(fields: Record<string, unknown>, message = 'failed'): Error {
  return Object.assign(new Error(message), fields)
}

const unique = driverError({ code: '23505', constraint: 'ux_items' })
const foreignKey = driverError({ code: '23503', constraint: 'fk_items' })
const deadlock = driverError({ code: '40P01' })
const lockTimeout = driverError({ code: '55P03' })

function answers(error: unknown): { unique: boolean; foreignKey: boolean; deadlock: boolean; lockTimeout: boolean } {
  return {
    unique: isUniqueViolation(error),
    foreignKey: isForeignKeyViolation(error),
    deadlock: isDeadlock(error),
    lockTimeout: isLockTimeout(error),
  }
}

const NONE = { unique: false, foreignKey: false, deadlock: false, lockTimeout: false }

describe('isUniqueViolation, isForeignKeyViolation, isDeadlock, isLockTimeout', () => {
  const wrappers: [string, (error: Error) => unknown][] = [
    ['TransactionRolledBackError', (error) => TransactionRolledBackError.commitRefused(error)],
    ['an array', (error) => [new Error('first'), error]],
    ['AggregateError', (error) => new AggregateError([new Error('first'), error])],
    ['all of them, nested', (error) => TransactionRolledBackError.callRefused([new AggregateError([[new Error('first'), error]])])],
  ]

  it.each(wrappers)('look through %s', (_name, wrap) => {
    expect(answers(wrap(unique))).toEqual({ ...NONE, unique: true })
    expect(answers(wrap(foreignKey))).toEqual({ ...NONE, foreignKey: true })
    expect(answers(wrap(deadlock))).toEqual({ ...NONE, deadlock: true })
    expect(answers(wrap(lockTimeout))).toEqual({ ...NONE, lockTimeout: true })
  })

  it('look through LockNotGrantedError, whose reason counts too', () => {
    const wrapped = (error: Error): unknown => TransactionRolledBackError.callRefused([new LockNotGrantedError('orders', 'timeout', error)])

    expect(answers(wrapped(unique))).toEqual({ ...NONE, unique: true, lockTimeout: true })
    expect(answers(wrapped(foreignKey))).toEqual({ ...NONE, foreignKey: true, lockTimeout: true })
    expect(answers(wrapped(deadlock))).toEqual({ ...NONE, deadlock: true, lockTimeout: true })
  })

  it.each([unique, foreignKey, deadlock, lockTimeout])('do not look into the cause of any other error', (cause) => {
    const business = new Error('This name is taken', { cause })

    expect(answers(business)).toEqual(NONE)
    expect(answers(TransactionRolledBackError.commitRefused(business))).toEqual(NONE)
  })

  it('a refused lock is a deadlock only with the reason "deadlock"', () => {
    const refused = new LockNotGrantedError('orders', 'deadlock')

    expect(isDeadlock(refused)).toBe(true)
    expect(isDeadlock(TransactionRolledBackError.commitRefused(refused))).toBe(true)
    expect(isDeadlock(new LockNotGrantedError('orders', 'timeout'))).toBe(false)
  })

  it('a refused lock is a lock timeout only with the reason "timeout"', () => {
    const refused = new LockNotGrantedError('orders', 'timeout')

    expect(isLockTimeout(refused)).toBe(true)
    expect(isLockTimeout(TransactionRolledBackError.commitRefused(refused))).toBe(true)
    expect(isLockTimeout(new LockNotGrantedError('orders', 'deadlock'))).toBe(false)
  })

  it('an error that contains itself gets an answer', () => {
    const list: unknown[] = []
    const cyclic = TransactionRolledBackError.commitRefused(list)
    list.push(cyclic, list)

    expect(answers(cyclic)).toEqual(NONE)
    list.push(unique)
    expect(answers(cyclic)).toEqual({ ...NONE, unique: true })
  })

  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  const unreadable = Object.defineProperty(new Error('broken'), 'code', {
    get: () => {
      throw new Error('no code')
    },
  })

  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['a string', '23505'],
    ['a number', 2627],
    ['a symbol', Symbol('23505')],
    ['an empty array', []],
    ['an object that is no error', { code: '23505', number: 2627 }],
    ['an error without a code', new Error('duplicate key')],
    ['an error with a number of its own', driverError({ number: 2627 })],
    ['an error with a code of another type', driverError({ code: 23505 })],
    ['a MySQL duplicate', driverError({ code: 'ER_DUP_ENTRY', errno: 1062, sqlState: '23000' })],
    ['a MySQL deadlock', driverError({ code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' })],
    ['an error whose fields throw', unreadable],
    ['a revoked proxy', revoked.proxy],
  ])('%s gives false and does not throw', (_name, value) => {
    expect(answers(value)).toEqual(NONE)
    expect(isUniqueViolation(value, 'ux_items')).toBe(false)
    expect(isForeignKeyViolation(value, 'fk_items')).toBe(false)
  })

  it('a SQL Server error whose message is missing gives false for a named constraint', () => {
    const error = driverError({ code: 'EREQUEST', number: 2627, message: undefined })

    expect(isUniqueViolation(error)).toBe(true)
    expect(isUniqueViolation(error, 'ux_items')).toBe(false)
  })

  it('a PostgreSQL error that names no constraint does not match a named one', () => {
    expect(isUniqueViolation(driverError({ code: '23505' }), 'ux_items')).toBe(false)
  })
})
