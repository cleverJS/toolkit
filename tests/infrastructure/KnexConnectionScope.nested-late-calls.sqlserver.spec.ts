import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { isSqlServerConfigured, outcomeOf, rejectionOf, settledWithin } from './support/calls'
import { closeKnexLedger, committedCodes, IKnexLedger, openKnexLedger, seedKnexLedger } from './support/knexLedger'

const ANSWER_MS = 4000
const TEST_MS = 30_000
const ROUNDS = 40

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope on SQL Server, calls that nobody awaits in a nested transaction that fails', () => {
  let ledger: IKnexLedger

  beforeAll(async () => {
    ledger = await openKnexLedger('mssql')
  })

  beforeEach(() => seedKnexLedger(ledger))

  afterAll(() => closeKnexLedger(ledger))

  it.each<[string, (code: string) => Promise<unknown>]>([
    ['insert() of the repository', (code) => ledger.items.insert({ code })],
    ['a raw insert', (code) => Promise.resolve(ledger.scope.getConnection()('kro_items').insert({ code }))],
  ])(
    '%s, made up to 40 turns before the error: it is answered, and the outer transaction does not save it',
    async (_name, insert) => {
      const failure = new Error('the nested callback failed')
      const calls: Promise<string>[] = []

      for (let turns = 0; turns < ROUNDS; turns++) {
        await ledger.scope.transaction(async () => {
          await ledger.items.insert({ code: `o${turns}` })
          const nested = ledger.scope.transaction(async () => {
            calls.push(outcomeOf(insert(`n${turns}`)))
            for (let turn = 0; turn < turns; turn++) {
              await Promise.resolve()
            }
            throw failure
          })
          expect(await rejectionOf(nested)).toBe(failure)
        })
      }

      expect(await settledWithin(ANSWER_MS, Promise.all(calls))).toHaveLength(ROUNDS)
      expect((await committedCodes(ledger)).filter((code) => code.startsWith('n'))).toEqual([])
      expect(await committedCodes(ledger)).toHaveLength(ROUNDS)
    },
    TEST_MS
  )
})
