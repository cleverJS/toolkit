import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { numberedItems } from './support/calls'
import { closeKnexLedger, committedCodes, IKnexLedger, openKnexLedger, seedKnexLedger, TNewKnexItem } from './support/knexLedger'

function fullRows(count: number): TNewKnexItem[] {
  return numberedItems('r', count).map((row, qty) => ({ ...row, qty, parent_id: 1 }))
}

describe('KnexRepository.insertMany of many rows on PostgreSQL', () => {
  let ledger: IKnexLedger

  beforeAll(async () => {
    ledger = await openKnexLedger('postgresql')
  })

  afterAll(async () => {
    await closeKnexLedger(ledger)
  })

  beforeEach(async () => {
    await seedKnexLedger(ledger)
  })

  const valuesSent = (): number[] => ledger.sent.map(({ bindings }) => bindings.length)

  it('1000 rows are sent as one statement, without a transaction', async () => {
    await ledger.items.insertMany(fullRows(1000))

    expect(valuesSent()).toEqual([3000])
    expect(await committedCodes(ledger)).toHaveLength(1000)
  })

  it('one row more than the default batchSize goes in a second statement of the same transaction', async () => {
    await ledger.items.insertMany(fullRows(1001))

    expect(ledger.sent.map(({ sql }) => sql.split(' ')[0])).toEqual(['BEGIN;', 'insert', 'insert', 'COMMIT;'])
    expect(valuesSent()).toEqual([0, 3000, 3, 0])
    expect(await committedCodes(ledger)).toHaveLength(1001)
  })

  it('a batchSize with more values than PostgreSQL takes in one statement is lowered to what it takes', async () => {
    await ledger.items.insertMany(fullRows(22_000), { batchSize: 22_000 })

    expect(valuesSent()).toEqual([0, 65_535, 465, 0])
    expect(await committedCodes(ledger)).toHaveLength(22_000)
  })
})
