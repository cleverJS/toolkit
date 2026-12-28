import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  caught,
  isSqlServerConfigured,
  itemsStream,
  itemsStreamFailingAfter,
  numberedItems,
  outcomeOf,
  rejectionOf,
  settledWithin,
} from '../support/calls'
import {
  closeKnexLedger,
  committedCodes,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  openKnexLedger,
  rowsInTransaction,
  seedKnexLedger,
} from '../support/knexLedger'

const ANSWER_MS = 3000

const failures: [string, (ledger: IKnexLedger) => Promise<unknown>][] = [
  ['the server refuses a row', ({ items }) => items.bulkInsert(itemsStream<IKnexItem>([...numberedItems('b', 5), { code: 'dup' }]))],
  ['the input stream fails in the middle', ({ items }) => items.bulkInsert(itemsStreamFailingAfter<IKnexItem>(5000, new Error('input failed')))],
]

describe.skipIf(!isSqlServerConfigured()).each([1, 3])('a failed KnexRepository.bulkInsert() on SQL Server, pool of %i', (poolSize) => {
  let admin: IKnexLedger
  let ledger: IKnexLedger

  beforeAll(async () => {
    admin = await openKnexLedger('mssql')
  })

  afterAll(async () => {
    await closeKnexLedger(admin)
  })

  beforeEach(async () => {
    await seedKnexLedger(admin)
    ledger = connectKnexLedger('mssql', {}, poolSize)
  })

  afterEach(async () => {
    await caught(settledWithin(ANSWER_MS, ledger.db.destroy()))
  })

  function nextQueryAndTransaction(): Promise<string[]> {
    const next = [ledger.items.count(), ledger.scope.transaction(() => rowsInTransaction(ledger))]
    return Promise.all(next.map((pending) => outcomeOf(settledWithin(ANSWER_MS, pending))))
  }

  it.each(failures)('%s: the next query and the next transaction, sent at once, both work', { timeout: 15_000 }, async (_name, fail) => {
    await rejectionOf(fail(ledger))

    expect(await nextQueryAndTransaction()).toEqual(['ok', 'ok'])
    expect(await committedCodes(admin)).toEqual([])
  })

  it('callers that already wait for a connection when the load fails get an answer', async () => {
    const failing = rejectionOf(failures[0][1](ledger))
    const waiting = nextQueryAndTransaction()
    await failing

    expect(await waiting).toEqual(['ok', 'ok'])
  }, 15_000)

  it('after a next query and a next transaction sent at once, the pool closes without waiting for the failed connection', async () => {
    await rejectionOf(failures[0][1](ledger))
    await nextQueryAndTransaction()

    expect(await outcomeOf(settledWithin(ANSWER_MS, ledger.db.destroy()))).toBe('ok')
  }, 15_000)

  it('inside a transaction the connection stays open and goes back to the pool', async () => {
    const seen: { inside?: unknown; after?: unknown } = {}

    await caught(
      ledger.scope.transaction(async () => {
        seen.inside = await (ledger.scope.getConnection().client as { acquireConnection(): Promise<unknown> }).acquireConnection()
        await failures[0][1](ledger)
      })
    )
    const client = ledger.db.client as { acquireConnection(): Promise<unknown>; releaseConnection(connection: unknown): Promise<void> }
    seen.after = await client.acquireConnection()
    await client.releaseConnection(seen.after)

    expect(seen.after).toBe(seen.inside)
    expect(await nextQueryAndTransaction()).toEqual(['ok', 'ok'])
  }, 15_000)
})
