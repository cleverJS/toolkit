import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy, resolveMikroBulkInsertStrategy } from '../../../src/mikro'
import { itemsStream, rejectionOf } from '../support/calls'
import { IEveryType, openEveryType, TRow } from '../support/everyType'
import { kyselyOf } from '../support/streamTargets'

const at = new Date('2026-07-01T22:30:00.123Z')
const timeZone = process.env.TZ

describe('the strategy that resolveMikroBulkInsertStrategy() gives on PostgreSQL, called without a repository', () => {
  let library: IEveryType

  beforeAll(async () => {
    process.env.TZ = 'Europe/Ljubljana'
    library = await openEveryType()
  })

  beforeEach(async () => {
    await library.empty()
  })

  afterAll(async () => {
    await library.close()
    if (timeZone === undefined) {
      delete process.env.TZ
    } else {
      process.env.TZ = timeZone
    }
  })

  function load(strategy: IMikroBulkInsertStrategy, kysely: Kysely<any>, rows: TRow[]): Promise<number> {
    const objectToDBmapping = Object.fromEntries(Object.keys(rows[0]).map((key) => [key, key]))
    return strategy.execute({ kysely, isInTransaction: false, table: 'et_rows', stream: itemsStream(rows), objectToDBmapping })
  }

  it.each<[string, TRow]>([
    ['a Date', { ts: at, tstz: at, day: at }],
    ['an array', { texts: ['a', 'b,c'], nums: [1, -2] }],
    ['a Buffer', { bin: Buffer.from([0, 255]) }],
    ['an object for a json column', { docb: { a: 1 } }],
    ['undefined for a column with a default', { txt: 'a', dflt: undefined }],
  ])('stores %s as the batches do', async (_name, row) => {
    const kysely = kyselyOf(library.scope)
    await load(new KyselyChunkedBulkInsertStrategy(), kysely, [row])
    const [inBatches] = await library.saved()
    await library.empty()

    expect(await load(resolveMikroBulkInsertStrategy({ kysely }), kysely, [row])).toBe(1)

    expect(library.sent.some((sql) => /^copy/i.test(sql))).toBe(true)
    expect(await library.saved()).toEqual([inBatches])
  })

  it('with the Kysely of a transaction: the rows belong to it, also when isInTransaction says no', async () => {
    const failure = new Error('the callback failed')

    const error = await rejectionOf(
      library.scope.transaction(async () => {
        const kysely = kyselyOf(library.scope)
        await load(resolveMikroBulkInsertStrategy({ kysely }), kysely, [{ txt: 'a' }])
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect(await library.saved()).toEqual([])
  })
})
