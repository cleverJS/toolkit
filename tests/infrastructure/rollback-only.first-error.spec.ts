import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { isUniqueViolation, TransactionRolledBackError } from '../../src'

import { rejectionOf } from './support/calls'
import { closeKnexLedger, openKnexLedger, seedKnexLedger } from './support/knexLedger'
import { closeLedger, openLedger, seedLedger } from './support/ledger'

interface ISide {
  insert: (code: string) => Promise<unknown>
  transaction: (fn: () => Promise<unknown>) => Promise<unknown>
  seed: () => Promise<void>
  close: () => Promise<void>
}

const sides: [string, () => Promise<ISide>][] = [
  [
    'Knex',
    async () => {
      const ledger = await openKnexLedger('postgresql')
      return {
        insert: (code) => ledger.items.insert({ code }),
        transaction: (fn) => ledger.scope.transaction(fn),
        seed: () => seedKnexLedger(ledger),
        close: () => closeKnexLedger(ledger),
      }
    },
  ],
  [
    'MikroORM',
    async () => {
      const ledger = await openLedger('postgresql')
      return {
        insert: (code) => ledger.items.insert({ code }),
        transaction: (fn) => ledger.scope.transaction(fn),
        seed: () => seedLedger(ledger),
        close: () => closeLedger(ledger),
      }
    },
  ],
]

describe.each(sides)('several calls of one transaction that fail, %s on PostgreSQL', (_library, open) => {
  let side: ISide

  beforeAll(async () => {
    side = await open()
  })

  beforeEach(() => side.seed())

  afterAll(() => side.close())

  it('two calls run at once and both fail: the cause is the error of the first one, not what came after it', async () => {
    const errors: unknown[] = []

    const error = await rejectionOf(
      side.transaction(async () => {
        const results = await Promise.allSettled([side.insert('dup'), side.insert('other')])
        errors.push(...results.map((result): unknown => (result.status === 'rejected' ? result.reason : 'saved')))
      })
    )

    expect(errors.map((reason) => (reason as { code?: string }).code)).toEqual(['23505', '25P02'])
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(errors[0])
    expect(isUniqueViolation(error)).toBe(true)
  })
})
