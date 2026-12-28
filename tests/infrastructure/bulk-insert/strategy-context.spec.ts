import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IMikroBulkInsertContext } from '../../../src/mikro'
import { drain, itemsStream } from '../support/calls'
import { closeLedger, IItem, ILedger, itemsThrough, openLedger, seedLedger } from '../support/ledger'

describe('what MikroRepository.bulkInsert() tells a strategy of the caller, on PostgreSQL', () => {
  let ledger: ILedger

  beforeAll(async () => {
    ledger = await openLedger('postgresql')
  })

  beforeEach(() => seedLedger(ledger))

  afterAll(() => closeLedger(ledger))

  it('isInTransaction is true inside scope.transaction() and orm.em.transactional(), and false outside', async () => {
    const seen: boolean[] = []
    const items = itemsThrough(ledger, {
      execute: async ({ isInTransaction, stream }: IMikroBulkInsertContext) => {
        seen.push(isInTransaction)
        return (await drain(stream)).length
      },
    })
    const insert = (): Promise<number> => items.bulkInsert(itemsStream<IItem>([{ code: 'b1' }]))

    await insert()
    await ledger.scope.transaction(insert)
    await ledger.orm.em.transactional(insert)

    expect(seen).toEqual([false, true, true])
  })
})
