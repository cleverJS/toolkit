import { PassThrough } from 'stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { caught, firstRowOf, isSqlServerConfigured, numberedItems, outcomeOf, rejectionOf, settledWithin, sleep, where } from '../support/calls'
import { TDatabase } from '../support/knexLedger'
import { ICodeRow, ISide, ISideKind, knexSide, mikroSide } from '../support/repositorySides'

const ANSWER_MS = 2000
const STORED = 3000
const SENT = ['lost1', 'lost2']

type TRows = PassThrough & AsyncIterable<ICodeRow>

const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']
const targets = databases.flatMap((database): [string, TDatabase, ISideKind][] => [
  ['KnexRepository', database, knexSide],
  ['MikroRepository', database, mikroSide],
])

const failuresWhileWaiting: [string, (source: TRows, failure: Error) => void][] = [
  ['before any row, and never ends', (source, failure) => source.emit('error', failure)],
  [
    'after some rows, and then ends',
    (source, failure) => {
      SENT.forEach((code) => source.write({ code }))
      source.emit('error', failure)
      source.end()
    },
  ],
  [
    'after some rows, and then emits a second error',
    (source, failure) => {
      SENT.forEach((code) => source.write({ code }))
      source.emit('error', failure)
      source.emit('error', new Error('second error'))
      source.end()
    },
  ],
]

describe.each(targets)('bulkInsert() of %s on %s waits for a stream stopped early in its transaction', (_name, database, kind) => {
  let table: { dropTable: () => Promise<void> }
  let side: ISide
  let source: TRows
  let uncaught: unknown[]

  const note = (error: unknown): void => {
    uncaught.push(error)
  }

  beforeAll(async () => {
    table = await kind.createTable(database, numberedItems('s', STORED))
  })

  afterAll(async () => {
    await table.dropTable()
  })

  beforeEach(async () => {
    side = await kind.connect(database, 2)
    for (const code of SENT) {
      await side.items.delete(where({ code }))
    }
    source = new PassThrough({ objectMode: true }) as TRows
    uncaught = []
    process.on('uncaughtException', note)
  })

  afterEach(async () => {
    process.off('uncaughtException', note)
    source.destroy()
    await caught(settledWithin(ANSWER_MS, side.close()))
  })

  async function insertAfterStoppedStream(whileWaiting: () => void): Promise<Record<string, unknown>> {
    const { items } = side
    const seen: { answer?: unknown; next?: number } = {}
    const transaction = await outcomeOf(
      settledWithin(
        ANSWER_MS,
        side.transaction(async () => {
          await firstRowOf((items as unknown as { stream(payload: object): TRows }).stream({ select: ['code'] }))
          const inserting = items.bulkInsert(source).catch((error: unknown) => error)
          whileWaiting()
          seen.answer = await inserting
          seen.next = await items.count()
        })
      )
    )
    const { answer, next } = seen
    source.destroy()
    return { answer, next, transaction, committed: await settledWithin(ANSWER_MS, items.count()), uncaught }
  }

  function rejectedWith(failure: Error): Record<string, unknown> {
    return { answer: failure, next: STORED, transaction: 'ok', committed: STORED, uncaught: [] }
  }

  it.each(failuresWhileWaiting)(
    'the source emits an error %s: the caller gets that error, none of its rows are committed, the next call answers',
    async (_when, fail) => {
      const failure = new Error('source failed')

      const seen = await insertAfterStoppedStream(() => fail(source, failure))

      expect(seen).toEqual(rejectedWith(failure))
      expect(seen.answer).toBe(failure)
    },
    10_000
  )

  it('the source was destroyed with an error before the call: the caller gets that error, none of its rows are committed', async () => {
    const failure = new Error('source failed')
    const reported = rejectionOf(new Promise((_resolve, reject) => source.once('error', reject)))
    SENT.forEach((code) => source.write({ code }))
    source.destroy(failure)
    await reported
    await sleep(0)

    const seen = await insertAfterStoppedStream(() => undefined)

    expect(seen).toEqual(rejectedWith(failure))
    expect(seen.answer).toBe(failure)
  }, 10_000)
})
