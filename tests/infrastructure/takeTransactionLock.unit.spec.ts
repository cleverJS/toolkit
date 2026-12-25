import { describe, expect, it } from 'vitest'

import { LockNotGrantedError } from '../../src'
import { takeTransactionLock } from '../../src/infrastructure/scope/takeTransactionLock'
import { TransactionLevel } from '../../src/infrastructure/scope/TransactionLevel'

import { rejectionOf } from './support/calls'

class Level extends TransactionLevel {}

describe('takeTransactionLock on SQL Server', () => {
  it.each([
    ['-2 (cancelled)', [{ result: -2 }]],
    ['-999 (wrong call)', [{ result: -999 }]],
    ['2, a value it does not know', [{ result: 2 }]],
    ['null', [{ result: null }]],
    ['no row', []],
  ])('sp_getapplock answering %s is an ordinary error, not a granted lock, and fails the transaction', async (_name, rows) => {
    const level = new Level()

    const error = await rejectionOf(
      takeTransactionLock({ level, dialect: () => 'mssql', query: () => Promise.resolve(rows) }, 'orders:42', { waitMs: 0 })
    )

    expect(error).not.toBeInstanceOf(LockNotGrantedError)
    expect(error.message).toMatch(/sp_getapplock/)
    expect(level.hasFailed).toBe(true)
  })
})
