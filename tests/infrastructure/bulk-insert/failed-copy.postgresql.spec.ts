import type { Knex } from 'knex'
import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TransactionRolledBackError } from '../../../src'
import { PostgresBulkInsertStrategy } from '../../../src/knex'
import { IMikroBulkInsertContext, PostgresCopyBulkInsertStrategy } from '../../../src/mikro'
import { rejectionOf, settledWithin, sleep, watchTimers } from '../support/calls'
import { numberedNotes } from '../support/otherCalls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  IServer,
  IStreamTarget,
  openServer,
  openTarget,
  savedNotes,
  sentThrough,
  TLibrary,
} from '../support/streamTargets'

const TEST_MS = 30_000
const IDLE_MS = 7_654_321
const ROWS = 5000
const TEXT_COLUMN_LENGTH = 60
const MORE_ROWS_THAN_BUFFERS_HOLD = 3_000_000
const UNCHANGED_MS = 1000
const LOST_CONNECTION = /terminating connection|Connection terminated|EPIPE|ECONNRESET/

type TText = Pick<INote, 'text'>
type TNotes = Readable & AsyncIterable<INote>

interface IClientInside extends EventEmitter {
  connection: EventEmitter & { stream: EventEmitter & { write: (...args: unknown[]) => boolean } }
}

function rowsWith(row: TText): TNotes {
  return Readable.from([...numberedNotes('row', ROWS / 2), row, ...numberedNotes('later row', ROWS / 2)])
}

async function onceUnchanged(count: () => number): Promise<number> {
  let before = 0
  while (count() === 0 || count() !== before) {
    before = count()
    await sleep(UNCHANGED_MS)
  }
  return before
}

function listenersOf(client: IClientInside): Record<string, number> {
  const emitters = { client, connection: client.connection, socket: client.connection.stream }
  return Object.fromEntries(
    Object.entries(emitters).flatMap(([name, emitter]) =>
      emitter.eventNames().map((event) => [`${name} ${String(event)}`, emitter.listenerCount(event)] as const)
    )
  )
}

describe.each<TLibrary>(['MikroORM', 'Knex'])('COPY by bulkInsert(), %s, pool of one', (library) => {
  let server: IServer
  let target: IStreamTarget
  let client: IClientInside

  beforeAll(async () => {
    server = await openServer('postgresql')
    await createStreamTables(server, 'postgresql')
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, 'postgresql'])
    await target.notes.insert({ text: 'saved before' })
    client = target.connections[0] as IClientInside
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await target.close()
  }, TEST_MS)

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function* failingRows(failure: Error): AsyncGenerator<TText> {
    yield* numberedNotes('row', ROWS / 2)
    await sleep(20)
    throw failure
  }

  const sourceFailure = Object.assign(new Error('the source failed'), { code: 'SOURCE' })
  const failures: [string, string, () => TNotes][] = [
    ['an error of the source', 'SOURCE', () => Readable.from(failingRows(sourceFailure))],
    ['a value the column does not take', '22001', () => rowsWith({ text: 'x'.repeat(61) })],
    ['a unique key', '23505', () => rowsWith({ text: 'saved before' })],
    ['a unique key in the last row', '23505', () => Readable.from([...numberedNotes('row', ROWS), { text: 'saved before' }])],
  ]

  it.each(failures)(
    '%s, outside a transaction: nothing is saved, the connection goes back and works, no listener and no timer is left, 3 times in a row',
    async (_what, code, open) => {
      await target.notes.bulkInsert(Readable.from([{ text: 'also before' }]))
      const before = listenersOf(client)
      const timers = watchTimers(IDLE_MS)
      const sent = sentThrough(target)

      for (let round = 0; round < 3; round++) {
        const source = open()
        expect(await rejectionOf(settledWithin(5000, target.notes.bulkInsert(source, { idleMs: IDLE_MS })))).toMatchObject({ code })
        expect(source.destroyed).toBe(true)
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      }

      expect(sent.filter((sql) => sql.startsWith('COPY'))).toHaveLength(3)
      expect(target.connections).toHaveLength(1)
      expect(listenersOf(client)).toEqual(before)
      expect(timers()).toEqual({ made: 3, cleared: 3 })
      expect(await savedNotes(server)).toEqual(['saved before', 'also before'])
    },
    TEST_MS
  )

  it.each(failures)('%s, caught in a transaction: it can only roll back, and the connection works', async (_what, code, open) => {
    const seen: { error?: Error } = {}

    const error = await rejectionOf(
      settledWithin(
        5000,
        target.scope.transaction(async () => {
          await target.notes.insert({ text: 'in the transaction' })
          seen.error = await rejectionOf(target.notes.bulkInsert(open()))
        })
      )
    )

    expect(seen.error).toMatchObject({ code })
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(seen.error)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })

  it('a strategy that is called directly, and its source fails before the COPY starts: the call rejects with that error', async () => {
    const failure = new Error('the source failed')
    const source = new PassThrough({ objectMode: true }) as PassThrough & AsyncIterable<TText>
    const intoNotes = { table: 'ss_notes', objectToDBmapping: { text: 'text' } }
    const connection = target.scope.getConnection()
    const uncaught = vi.fn()
    process.once('uncaughtExceptionMonitor', uncaught)

    const inserting =
      library === 'Knex'
        ? new PostgresBulkInsertStrategy().execute(connection as Knex, source, intoNotes)
        : new PostgresCopyBulkInsertStrategy().execute({
            ...intoNotes,
            kysely: (connection as { getKysely(): IMikroBulkInsertContext['kysely'] }).getKysely(),
            isInTransaction: false,
            stream: source,
          })
    source.destroy(failure)

    expect(await rejectionOf(settledWithin(5000, inserting))).toBe(failure)
    process.off('uncaughtExceptionMonitor', uncaught)
    expect(uncaught).not.toHaveBeenCalled()
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('a lost connection: the caller gets the error, nothing is saved, and the pool opens another one', async () => {
    async function* rows(): AsyncGenerator<TText> {
      yield* numberedNotes('row', ROWS)
      await server.endSessions(target.program)
      await sleep(200)
      yield* numberedNotes('later', ROWS)
    }
    client.on('error', () => undefined)
    const ended = new Promise((resolve) => client.once('end', resolve))

    const error = await rejectionOf(settledWithin(5000, target.notes.bulkInsert(Readable.from(rows()))))
    await settledWithin(5000, ended)

    expect(error.message).toMatch(LOST_CONNECTION)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(target.connections).toHaveLength(2)
    expect(await savedNotes(server)).toEqual(['saved before'])
  })

  it('20,000 rows go to the server in a few large pieces, not one piece for each row', async () => {
    const write = vi.spyOn(client.connection.stream, 'write')

    expect(await target.notes.bulkInsert(Readable.from(numberedNotes('a row with some text', 20_000)))).toBe(20_000)

    expect(write.mock.calls.length).toBeLessThan(60)
  })

  it(
    'a slow database holds the source back',
    async () => {
      await server.firstColumn(
        "create or replace function ss_wait() returns trigger language plpgsql as 'begin perform pg_sleep(0.01); return new; end'"
      )
      await server.firstColumn('create trigger ss_wait before insert on ss_notes for each row execute function ss_wait()')
      try {
        const seen = { taken: 0 }
        function* rows(): Generator<TText> {
          while (seen.taken < MORE_ROWS_THAN_BUFFERS_HOLD) {
            seen.taken += 1
            yield { text: `row ${seen.taken}`.padEnd(TEXT_COLUMN_LENGTH, '.') }
          }
        }
        const inserted = rejectionOf(target.notes.bulkInsert(Readable.from(rows())))

        const taken = await onceUnchanged(() => seen.taken)
        await server.endSessions(target.program)

        expect(taken).toBeLessThan(MORE_ROWS_THAN_BUFFERS_HOLD)
        expect((await inserted).message).toMatch(LOST_CONNECTION)
      } finally {
        await server.firstColumn('drop trigger ss_wait on ss_notes')
        await server.firstColumn('drop function ss_wait')
      }
    },
    TEST_MS
  )
})
