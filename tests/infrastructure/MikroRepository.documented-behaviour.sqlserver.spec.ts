import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { TransactionRolledBackError } from '../../src'

import {
  caught,
  closeLedger,
  committedCodes,
  ILedger,
  inRequest,
  isSqlServerConfigured,
  openLedger,
  rejectionOf,
  seedLedger,
  statementsWith,
} from './support/ledger'

describe.skipIf(!isSqlServerConfigured())('MikroRepository: behaviour 4.0 documents for the migration notes, on SQL Server', () => {
  let ledger: ILedger

  beforeAll(async () => {
    ledger = await openLedger('mssql')
  })

  afterAll(async () => {
    await closeLedger(ledger)
  })

  beforeEach(async () => {
    await seedLedger(ledger)
  })

  it('documented, not prevented in 4.0: in Promise.all of two calls in a transaction the first fails on a conversion error that ends the transaction; the second row is committed outside it, and the caller gets TransactionRolledBackError', async () => {
    const error = await rejectionOf(
      inRequest(ledger, () =>
        ledger.scope.transaction(() =>
          caught(Promise.all([ledger.items.insert({ code: 'bad', qty: 'abc' as unknown as number }), ledger.items.insert({ code: 'p2' })]))
        )
      )
    )

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(statementsWith(ledger, 'p2')).toHaveLength(1)
    expect(await committedCodes(ledger)).toEqual(['p2'])
  })
})
