import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { numberedItems } from './support/calls'
import { closeKnexLedger, committedCodes, IKnexLedger, openKnexLedger, seedKnexLedger } from './support/knexLedger'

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

  it('more rows than SQL Server takes in one statement are still sent as one statement', async () => {
    await ledger.items.insertMany(numberedItems('r', 1001).map((row, qty) => ({ ...row, qty, parent_id: 1 })))

    expect(ledger.sent).toHaveLength(1)
    expect(ledger.sent[0].bindings).toHaveLength(3003)
    expect(await committedCodes(ledger)).toHaveLength(1001)
  })
})
