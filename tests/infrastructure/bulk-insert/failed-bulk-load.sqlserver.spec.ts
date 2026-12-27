import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TransactionRolledBackError } from '../../../src'
import { MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, rejectionOf, settledWithin, sleep, watchTimers } from '../support/calls'
import { numberedNotes } from '../support/otherCalls'
import { recordBulkLoads } from '../support/sentSql'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  IServer,
  IStreamTarget,
  mikroNotes,
  openServer,
  openTarget,
  savedNotes,
} from '../support/streamTargets'

const TEST_MS = 30_000
const IDLE_MS = 7_654_321
const ROWS = 5000

type TText = { text: string | null }
type TNotes = Readable & AsyncIterable<INote>
type TConnection = EventEmitter & Parameters<typeof recordBulkLoads>[0]

function listenersOf(connection: EventEmitter): Record<string, number> {
  return Object.fromEntries(connection.eventNames().map((event) => [String(event), connection.listenerCount(event)]))
}

function rowsWith(row: TText): TNotes {
  return Readable.from([...numberedNotes('row', ROWS / 2), row, ...numberedNotes('later row', ROWS / 2)])
}

describe.skipIf(!isSqlServerConfigured())('BulkLoad by bulkInsert() of MikroRepository on the connection of MikroORM, pool of one', () => {
  let server: IServer
  let target: IStreamTarget
  let connection: TConnection
  let loads: string[]

  beforeAll(async () => {
    server = await openServer('mssql')
    await createStreamTables(server, 'mssql')
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    await open()
    await target.notes.insert({ text: 'saved before' })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await target.close()
  }, TEST_MS)

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function open(driver: Record<string, unknown> = {}): Promise<void> {
    target = await openTarget(['MikroORM', 'mssql'], { driver })
    await target.execute('select 1 as one')
    connection = target.connections[0] as TConnection
    loads = []
    recordBulkLoads(connection, loads)
  }

  async function* failingRows(failure: Error): AsyncGenerator<TText> {
    yield* numberedNotes('row', ROWS / 2)
    await sleep(20)
    throw failure
  }

  const sourceFailure = Object.assign(new Error('the source failed'), { code: 'SOURCE' })
  const failures: [string, Record<string, unknown>, () => TNotes][] = [
    ['an error of the source', { code: 'SOURCE' }, () => Readable.from(failingRows(sourceFailure))],
    ['a value that is too long for the column', { number: 2628 }, () => rowsWith({ text: 'x'.repeat(61) })],
    ['null for a column that takes none', { number: 515 }, () => rowsWith({ text: null })],
    ['a unique key', { number: 2627 }, () => rowsWith({ text: 'saved before' })],
    ['a unique key in the last row', { number: 2627 }, () => Readable.from([...numberedNotes('row', ROWS), { text: 'saved before' }])],
  ]

  it.each(failures)(
    '%s, outside a transaction: nothing is saved, the connection goes back and works, no listener and no timer is left, 3 times in a row',
    async (_what, expected, rows) => {
      await target.notes.bulkInsert(Readable.from([{ text: 'also before' }]))
      const before = listenersOf(connection)
      const timers = watchTimers(IDLE_MS)

      for (let round = 0; round < 3; round++) {
        const source = rows()
        expect(await rejectionOf(settledWithin(5000, target.notes.bulkInsert(source, { idleMs: IDLE_MS })))).toMatchObject(expected)
        expect(source.destroyed).toBe(true)
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      }

      expect(loads).toHaveLength(4)
      expect(target.connections).toHaveLength(1)
      expect(listenersOf(connection)).toEqual(before)
      expect(timers()).toEqual({ made: 3, cleared: 3 })
      expect(await savedNotes(server)).toEqual(['saved before', 'also before'])
      expect(await target.notes.bulkInsert(Readable.from([{ text: 'after' }]))).toBe(1)
    },
    TEST_MS
  )

  it.each(failures)('%s, caught in a transaction: it can only roll back, and the connection works', async (_what, expected, rows) => {
    const seen: { error?: Error } = {}

    const error = await rejectionOf(
      settledWithin(
        5000,
        target.scope.transaction(async () => {
          await target.notes.insert({ text: 'in the transaction' })
          seen.error = await rejectionOf(target.notes.bulkInsert(rows()))
        })
      )
    )

    expect(seen.error).toMatchObject(expected)
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(seen.error)
    expect(loads).toHaveLength(1)
    expect(target.connections).toHaveLength(1)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })

  it.each([
    ['the request timeout of the connection', { requestTimeout: 300 }, undefined],
    ['the timeout of the strategy', {}, new MssqlBulkLoadBulkInsertStrategy({ timeout: 300 })],
  ])('%s passes while the source rests: the insert fails, nothing is saved, and the connection works', async (_what, driver, strategy) => {
    await target.close()
    await open(driver)
    async function* slowRows(): AsyncGenerator<TText> {
      yield* numberedNotes('row', 10)
      await sleep(1500)
      yield* numberedNotes('late', 10)
    }

    const error = await rejectionOf(settledWithin(5000, mikroNotes(target, strategy).bulkInsert(Readable.from(slowRows()) as TNotes)))

    expect(error).toMatchObject({ code: 'ETIMEOUT' })
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(target.connections).toHaveLength(1)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })

  it.each([
    ['outside a transaction', (call: () => Promise<unknown>) => call()],
    ['inside a transaction', (call: () => Promise<unknown>) => target.scope.transaction(call)],
  ])('a lost connection %s: the caller gets the error, nothing is saved, and the pool opens another one', async (_where, run) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    async function* rows(): AsyncGenerator<TText> {
      yield* numberedNotes('row', ROWS)
      await server.endSessions(target.program)
      await sleep(200)
      yield* numberedNotes('later', ROWS)
    }

    const error = await rejectionOf(
      settledWithin(
        5000,
        run(() => target.notes.bulkInsert(Readable.from(rows()) as TNotes))
      )
    )

    expect(error.message).toMatch(/kill state|Connection lost|socket hang up|ECONNRESET|EPIPE/)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(target.connections).toHaveLength(2)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })

  it('a call beside a load outside a transaction gets the connection only after the last row', async () => {
    const seen: { isLoaded: boolean; count?: number } = { isLoaded: false }
    async function* rows(): AsyncGenerator<TText> {
      yield* numberedNotes('row', 1000)
      await sleep(200)
      seen.isLoaded = true
      yield { text: 'the last one' }
    }

    const loading = target.notes.bulkInsert(Readable.from(rows()) as TNotes)
    await sleep(100)
    const counting = target.notes.count().then((count) => Object.assign(seen, { count, isLoaded: seen.isLoaded }))

    expect(await settledWithin(5000, loading)).toBe(1001)
    expect(await settledWithin(5000, counting)).toEqual({ isLoaded: true, count: 1002 })
    expect(target.connections).toHaveLength(1)
  })

  it('100 inserts stopped by their source at any point: each fails with its error, and the connection serves the next one', async () => {
    const outcomes = new Set<string>()

    for (let round = 0; round < 100; round++) {
      const failure = new Error('stopped')
      async function* rows(): AsyncGenerator<TText> {
        yield* numberedNotes(`row ${round}`, round * 40)
        if (round % 3 === 0) {
          await sleep(round % 7)
        }
        yield { text: `the last of ${round}` }
        throw failure
      }
      outcomes.add((await rejectionOf(settledWithin(5000, target.notes.bulkInsert(Readable.from(rows()) as TNotes)))).message)
    }

    expect([...outcomes]).toEqual(['stopped'])
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(target.connections).toHaveLength(1)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })
})
