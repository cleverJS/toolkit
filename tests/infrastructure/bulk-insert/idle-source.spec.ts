import { PassThrough, pipeline, Readable, Transform } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeRow } from '../../../src/streams'
import { caught, gate, rejectionOf, settledWithin, sleep, watchTimers } from '../support/calls'
import { TDatabase } from '../support/knexLedger'
import { AT_ONCE_MS, numberedNotes } from '../support/otherCalls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  IServer,
  IStreamTarget,
  notesInBatches,
  openServer,
  openTarget,
  savedNotes,
  targets,
} from '../support/streamTargets'

const TEST_MS = 30_000
const IDLE_MS = 400

const tookTooLong = {
  code: 'ERR_STREAM_IDLE',
  message:
    `The source of bulkInsert() gave no row for ${IDLE_MS} ms, so the insert was stopped. ` +
    'A usual cause is a source that waits for the connection the insert holds',
}

type TText = Pick<INote, 'text'>
type TNotes = Readable & AsyncIterable<INote>

const lockTable: Record<TDatabase, string> = {
  postgresql: 'lock table ss_notes in exclusive mode',
  mssql: 'select top 0 text from ss_notes with (tablockx, holdlock)',
}

async function* rowsAfter(count: number, wait: (index: number) => Promise<unknown>): AsyncGenerator<TText> {
  for (const [index, row] of numberedNotes('row', count).entries()) {
    await wait(index)
    yield row
  }
}

function flowing(rows: number, lookup: () => Promise<unknown>): TNotes {
  const transform = new Transform({ objectMode: true, transform: (row, _encoding, done) => void lookup().then(() => done(null, row), done) })
  return pipeline(Readable.from(numberedNotes('row', rows)), transform, () => undefined)
}

describe.each(targets)('bulkInsert() whose source gives no more rows, %s on %s, pool of one', (library, database) => {
  let server: IServer
  let target: IStreamTarget
  let callsOfSource: Promise<unknown>[]

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, database])
    callsOfSource = []
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await target.close()
    if ((await server.openWork(target.program)) > 0) {
      await server.endSessions(target.program)
    }
  }, TEST_MS)

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return settledWithin(IDLE_MS + 3000, target.scope.transaction(fn))
  }

  function insertFrom(source: TNotes): Promise<number> {
    return target.notes.bulkInsert(source, { idleMs: IDLE_MS })
  }

  function bySource<T>(call: Promise<T>): Promise<T> {
    callsOfSource.push(call.catch(() => undefined))
    return call
  }

  async function expectUsable(): Promise<void> {
    await settledWithin(
      AT_ONCE_MS,
      target.scope.transaction(() => target.notes.insert({ text: 'next' }))
    )
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual(['next'])
  }

  function insertDuringLookup(lookup: () => Promise<unknown>, insert: (source: TNotes) => Promise<unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      let lookups = 0
      const source = flowing(3000, () => {
        const call = bySource(lookup())
        lookups += 1
        if (lookups === 3) {
          insert(source).then(resolve, reject)
        }
        return call
      })
    })
  }

  async function insertWhatNestedWrites(): Promise<unknown> {
    const source = new PassThrough({ objectMode: true })
    source.on('error', () => undefined)
    const producing = target.scope.transaction(async () => {
      for (const row of numberedNotes('row', 3000)) {
        await target.notes.count()
        await writeRow(source, row)
      }
      source.end()
    })
    return Promise.all([insertFrom(source as TNotes), bySource(producing)])
  }

  const endsOrIsRefused = { code: expect.stringMatching(/^ERR_(STREAM_IDLE|BULK_INSERT_OPEN)$/) as string }
  const orders: [string, object, () => Promise<unknown>][] = [
    [
      'a raw query at each row',
      tookTooLong,
      () => insertFrom(Readable.from(rowsAfter(3000, (index) => bySource(target.execute(`insert into ss_notes (text) values ('raw ${index}')`))))),
    ],
    [
      'a transform that flows already, with scope.lock()',
      database === 'mssql' ? { code: 'ERR_BULK_INSERT_OPEN' } : endsOrIsRefused,
      () => insertDuringLookup(() => target.scope.lock('row', { waitMs: 0 }), insertFrom),
    ],
    [
      'a transform that flows already, with a nested transaction',
      library === 'MikroORM' && database === 'mssql' ? endsOrIsRefused : tookTooLong,
      () => insertDuringLookup(() => target.scope.transaction(() => target.notes.count()), insertFrom),
    ],
    [
      'a source of the outer transaction, and the insert in a nested one',
      tookTooLong,
      () =>
        insertDuringLookup(
          () => target.notes.count(),
          (source) => target.scope.transaction(() => insertFrom(source))
        ),
    ],
    ['a source of a nested transaction, and the insert in the outer one', tookTooLong, insertWhatNestedWrites],
  ]

  it.each(orders)(
    '%s: the insert fails, nothing is saved, the call of the source ends too, and the next transaction works',
    async (_order, failure, insert) => {
      const error = await rejectionOf(
        inTransaction(async () => {
          await target.notes.insert({ text: 'before' })
          await insert()
        })
      )
      await settledWithin(AT_ONCE_MS, Promise.all(callsOfSource))

      expect(error).toMatchObject(failure)
      expect(await savedNotes(server)).toEqual([])
      await expectUsable()
    },
    TEST_MS
  )

  const never = new Promise<never>(() => undefined)
  const stops: [string, () => TNotes][] = [
    ['a generator before its first row', () => Readable.from(rowsAfter(3000, () => never))],
    ['a generator after row 1500', () => Readable.from(rowsAfter(3000, (index) => (index < 1500 ? Promise.resolve() : never)))],
    ['a stream before its first row', () => new PassThrough({ objectMode: true }) as TNotes],
    [
      'a stream after row 1500',
      () => {
        const source = new PassThrough({ objectMode: true, highWaterMark: 3000 })
        numberedNotes('row', 1500).forEach((row) => source.write(row))
        return source as TNotes
      },
    ],
  ]

  describe.each(stops)('%s stops', (_stop, sourceOf) => {
    it.each<[string, (work: () => Promise<unknown>) => Promise<unknown>]>([
      ['inside a transaction', (work) => inTransaction(work)],
      ['outside a transaction', (work) => settledWithin(IDLE_MS + 3000, work())],
    ])('%s: the insert fails, nothing is saved, the source is destroyed, and the next transaction works', async (_where, run) => {
      const source = sourceOf()

      expect(await rejectionOf(run(() => insertFrom(source)))).toMatchObject(tookTooLong)

      expect(source.destroyed).toBe(true)
      expect(await savedNotes(server)).toEqual([])
      await server.firstColumn('delete from ss_notes')
      await expectUsable()
    })

    it('inside a transaction in batches: the same', async () => {
      const error = await rejectionOf(inTransaction(() => notesInBatches(target).bulkInsert(sourceOf(), { idleMs: IDLE_MS })))

      expect(error).toMatchObject(tookTooLong)
      await expectUsable()
    })
  })

  it.runIf(library === 'Knex' || database === 'mssql')(
    'outside a transaction, a pool that gives no connection in time: the source is destroyed, no timer is left, and the next transaction works',
    async () => {
      await target.close()
      target = await openTarget([library, database], { knex: { acquireConnectionTimeout: 100 }, acquireTimeoutMillis: 100 })
      await insertFrom(Readable.from(numberedNotes('first', 1)))
      await server.firstColumn('delete from ss_notes')
      const warn = vi.spyOn(process, 'emitWarning')
      const source = Readable.from(numberedNotes('row', 3000))
      const timers = watchTimers(IDLE_MS)
      const taken = gate()
      const released = gate()

      const holding = target.scope.transaction(async () => {
        await target.notes.count()
        taken.open()
        await released.opened
      })
      await taken.opened
      const error = await rejectionOf(settledWithin(AT_ONCE_MS, insertFrom(source)))
      await new Promise(setImmediate)
      const left = { ...timers(), isSourceDestroyed: source.destroyed }
      released.open()
      await holding

      expect(error.message).toMatch(/^(Knex: Timeout acquiring a connection|operation timed out)/)
      expect(warn).not.toHaveBeenCalled()
      expect(left).toEqual({ made: 1, cleared: 1, isSourceDestroyed: true })
      await expectUsable()
    }
  )

  it('a source that gives each row within the limit works, also when all rows together take several times the limit', async () => {
    const count = await settledWithin(10_000, insertFrom(Readable.from(rowsAfter(10, () => sleep(IDLE_MS / 2)))))

    expect(count).toBe(10)
    expect(await savedNotes(server)).toHaveLength(10)
  })

  it.each([40, 20_000])(
    'a database that is slower than the limit works, with a source of %i rows that has ended or is held back meanwhile',
    async (count) => {
      await server.firstColumn('begin transaction')
      await server.firstColumn(lockTable[database])
      const seen: { isSettled: boolean } = { isSettled: false }
      const inserted = insertFrom(Readable.from(numberedNotes('row', count))).finally(() => (seen.isSettled = true))
      void caught(inserted)
      await sleep(3 * IDLE_MS)
      const { isSettled } = seen
      await server.firstColumn('commit')

      expect(await settledWithin(10_000, inserted)).toBe(count)
      expect(isSettled).toBe(false)
      expect(await savedNotes(server)).toHaveLength(count)
    },
    TEST_MS
  )
})
