import { PassThrough } from 'stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { TransactionRolledBackError } from '../../../src'
import { caught, isSqlServerConfigured, itemsStream, numberedItems, outcomeOf, rejectionOf, settledWithin, where } from '../support/calls'
import { TDatabase } from '../support/knexLedger'
import { ICodeRow, ISide, ISideKind, knexSide, mikroSide } from '../support/repositorySides'

const ANSWER_MS = 1500
const TRANSACTION_MS = 5000
const ROWS = numberedItems('s', 3000)

type TRows = PassThrough & AsyncIterable<ICodeRow>

interface IRefusal {
  rejection: Error
  expected: unknown
}

interface IPair {
  database: TDatabase
  targetName: string
  target: ISideKind
  sourceName: string
  source: ISideKind
}

const knex = { targetName: 'KnexRepository', target: knexSide }
const mikro = { targetName: 'MikroRepository', target: mikroSide }
const fromKnex = { sourceName: 'KnexRepository', source: knexSide }
const fromMikro = { sourceName: 'MikroRepository', source: mikroSide }

const pairs: IPair[] = [
  { database: 'postgresql', ...knex, ...fromKnex },
  { database: 'postgresql', ...mikro, ...fromMikro },
]
if (isSqlServerConfigured()) {
  pairs.push({ database: 'mssql', ...knex, ...fromKnex }, { database: 'mssql', ...knex, ...fromMikro }, { database: 'mssql', ...mikro, ...fromMikro })
}

async function refusedInRollbackOnlyTransaction(target: ISide, open: () => TRows): Promise<IRefusal> {
  const seen: { first?: Error; rejection?: Error } = {}
  await caught(
    target.transaction(async () => {
      seen.first = await rejectionOf(target.items.insert({ code: 's0' }))
      seen.rejection = await rejectionOf(target.items.bulkInsert(open()))
    })
  )
  expect(seen.rejection).toBeInstanceOf(TransactionRolledBackError)
  return { rejection: seen.rejection as Error, expected: { cause: seen.first } }
}

const failures: [string, (target: ISide, rows: TRows) => Promise<IRefusal>][] = [
  [
    'the target cannot give a connection',
    async (target, rows) => {
      const { items, message } = await target.itemsWithoutConnection()
      return { rejection: await rejectionOf(items.bulkInsert(rows)), expected: { message: expect.stringContaining(message) as string } }
    },
  ],
  ...(['strategy', 'hook', 'mapper'] as const).map((part): [string, (target: ISide, rows: TRows) => Promise<IRefusal>] => [
    `the ${part} fails before the strategy reads a row`,
    async (target, rows) => {
      const failure = new Error(`${part} failed`)
      const rejection = await rejectionOf(target.itemsFailingIn(part, failure).bulkInsert(rows))
      expect(rejection).toBe(failure)
      return { rejection, expected: { message: failure.message } }
    },
  ]),
  ['the transaction is already rollback-only', (target, rows) => refusedInRollbackOnlyTransaction(target, () => rows)],
]

describe.each(pairs)(
  'a failed bulkInsert() of $targetName on $database, rows from the stream() of $sourceName',
  ({ database, target: targetKind, source: sourceKind }) => {
    const tables: { dropTable: () => Promise<void> }[] = []
    let target: ISide
    let source: ISide
    let rows: TRows | undefined

    beforeAll(async () => {
      for (const kind of new Set([targetKind, sourceKind])) {
        tables.push(await kind.createTable(database, ROWS))
      }
    })

    afterAll(async () => {
      for (const { dropTable } of tables) {
        await dropTable()
      }
    })

    beforeEach(async () => {
      target = await targetKind.connect(database, 4)
      source = await sourceKind.connect(database, 1)
      await target.items.delete(where({ code: 'after' }))
    })

    afterEach(async () => {
      rows?.destroy()
      rows = undefined
      await caught(settledWithin(ANSWER_MS, Promise.all([target.close(), source.close()])))
    })

    function streamOf(side: ISide): TRows {
      rows = (side.items as unknown as { stream(payload: object): TRows }).stream({ select: ['code'] })
      return rows
    }

    it.each(failures)(
      '%s: the caller gets that error, the source is closed, the next query on its pool of one works',
      { timeout: 10_000 },
      async (_name, fail) => {
        const stream = streamOf(source)

        const { rejection, expected } = await fail(target, stream)
        const closed = stream.destroyed
        const next = await outcomeOf(settledWithin(ANSWER_MS, source.items.count()))

        expect(rejection).toMatchObject(expected as object)
        expect({ closed, next }).toEqual({ closed: true, next: 'ok' })
      }
    )

    it('rows from a stream of the same transaction, a hook fails on the first row: the next call of the transaction runs, the transaction commits', async () => {
      const side = target
      const failure = new Error('hook failed')
      const seen: { rejection?: Error } = {}

      const outcome = await outcomeOf(
        settledWithin(
          TRANSACTION_MS,
          side.transaction(async () => {
            seen.rejection = await rejectionOf(side.itemsFailingIn('hook', failure).bulkInsert(streamOf(side)))
            await side.items.insert({ code: 'after' })
          })
        )
      )

      expect(seen.rejection).toBe(failure)
      expect(outcome).toBe('ok')
      expect(await side.items.count(where({ code: 'after' }))).toBe(1)
    }, 10_000)

    it('rows from a stream of the same transaction, the strategy fails: the transaction is rolled back with that error as cause', async () => {
      const failure = new Error('strategy failed')

      const error = await rejectionOf(
        settledWithin(
          TRANSACTION_MS,
          target.transaction(async () => {
            await target.items.insert({ code: 'after' })
            await caught(target.itemsFailingIn('strategy', failure).bulkInsert(streamOf(target)))
          })
        )
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(failure)
      expect(await target.items.count(where({ code: 'after' }))).toBe(0)
    }, 10_000)

    it.each<[string, () => TRows]>([
      ['fails while it closes', () => streamFailingToClose(new Error('close failed'))],
      ['fails on its own before the call is refused', () => failedStream(new Error('source failed'))],
    ])('a source without an error listener that %s: the caller gets the refusal, no error goes unhandled', async (_name, open) => {
      const uncaught: unknown[] = []
      const note = (error: unknown): void => {
        uncaught.push(error)
      }
      process.on('uncaughtException', note)
      try {
        const seen: { closed?: Promise<unknown> } = {}

        const { rejection, expected } = await refusedInRollbackOnlyTransaction(target, () => {
          rows = open()
          seen.closed = new Promise((resolve) => rows?.on('close', resolve))
          return rows
        })
        const closed = await outcomeOf(settledWithin(ANSWER_MS, seen.closed as Promise<unknown>))

        expect(rejection).toMatchObject(expected as object)
        expect({ closed, uncaught }).toEqual({ closed: 'ok', uncaught: [] })
      } finally {
        process.off('uncaughtException', note)
      }
    })
  }
)

function streamFailingToClose(failure: Error): TRows {
  const stream = new PassThrough({ objectMode: true, destroy: (_error, callback) => callback(failure) })
  stream.write({ code: 'c1' })
  return stream as TRows
}

function failedStream(failure: Error): TRows {
  const stream = itemsStream<ICodeRow>([{ code: 'c1' }])
  stream.destroy(failure)
  return stream
}
