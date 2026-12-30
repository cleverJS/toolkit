import knex, { Knex } from 'knex'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { IBulkInsertStrategy, IdentityMapper } from '../../../src'
import { KnexConnectionScope, KnexRepository } from '../../../src/knex'
import { drain, rejectionOf, sleep, watchTimers } from '../support/calls'
import { numberedNotes } from '../support/otherCalls'
import { INote, registry } from '../support/streamTargets'

const FIVE_MINUTES = 300_000

type TNotes = Readable & AsyncIterable<INote>

const drainingStrategy: IBulkInsertStrategy<Knex> = {
  execute: async (_knex, rows) => (await drain(rows)).length,
}

function repositoryWith(bulkInsertStrategy: IBulkInsertStrategy<Knex>): KnexRepository<INote, INote, 'id'> {
  const scope = new KnexConnectionScope(knex({ client: 'pg' }))
  return new KnexRepository(scope, new IdentityMapper<INote>(), {
    table: 'unused',
    primary: ['id'],
    conditionRegistry: registry('postgresql'),
    bulkInsertStrategy,
  })
}

function sourceOf(rows: object[]): TNotes {
  return Readable.from(rows)
}

function openSource(rows: object[]): PassThrough & TNotes {
  const source = new PassThrough({ objectMode: true })
  rows.forEach((row) => source.write(row))
  return source as PassThrough & TNotes
}

describe('the idle limit of bulkInsert() of a KnexRepository', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([
    ['five minutes by default, before the first row', undefined, [], FIVE_MINUTES],
    ['five minutes by default, after some rows', undefined, numberedNotes('row', 3), FIVE_MINUTES],
    ['the given limit', { idleMs: 50 }, numberedNotes('row', 3), 50],
  ])('rejects with ERR_STREAM_IDLE after %s', async (_name, options, rows, limit) => {
    const seen: { error?: Error } = {}

    const call = repositoryWith(drainingStrategy)
      .bulkInsert(openSource(rows), options)
      .catch((error: Error) => (seen.error = error))
    await vi.advanceTimersByTimeAsync(limit - 1)
    expect(seen).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    await call

    expect(seen.error).toMatchObject({ code: 'ERR_STREAM_IDLE', message: expect.stringContaining(`gave no row for ${limit} ms`) as string })
  })

  it('counts from the last row, not from the call', async () => {
    const source = openSource([])
    const seen: { error?: Error } = {}

    const call = repositoryWith(drainingStrategy)
      .bulkInsert(source, { idleMs: 50 })
      .catch((error: Error) => (seen.error = error))
    for (const row of numberedNotes('row', 5)) {
      await vi.advanceTimersByTimeAsync(40)
      source.write(row)
    }
    await vi.advanceTimersByTimeAsync(49)
    expect(seen).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    await call

    expect(seen.error).toMatchObject({ code: 'ERR_STREAM_IDLE' })
  })

  const slowStrategy: IBulkInsertStrategy<Knex> = {
    execute: async (_knex, rows) => {
      await sleep(1000)
      return (await drain(rows)).length
    },
  }

  it.each([1, 20, 40, 60, 500])('does not count after the source has ended: %i rows, and an insert that takes them only later', async (count) => {
    const inserted = repositoryWith(slowStrategy).bulkInsert(sourceOf(numberedNotes('row', count)), { idleMs: 50 })
    const outcome = inserted.catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(1000)

    expect(await outcome).toBe(count)
  })

  it('does not count the time in which the insert takes no rows, and counts again after it', async () => {
    const seen: { error?: Error } = {}

    const call = repositoryWith(slowStrategy)
      .bulkInsert(openSource(numberedNotes('row', 500)), { idleMs: 50 })
      .catch((error: Error) => (seen.error = error))
    await vi.advanceTimersByTimeAsync(1049)
    expect(seen).toEqual({})
    await vi.advanceTimersByTimeAsync(51)
    await call

    expect(seen.error).toMatchObject({ code: 'ERR_STREAM_IDLE' })
  })

  const failure = new Error('failed')
  const failingStrategy: IBulkInsertStrategy<Knex> = {
    execute: () => Promise.reject(failure),
  }
  const failingLaterStrategy: IBulkInsertStrategy<Knex> = {
    execute: async () => {
      await sleep(50)
      throw failure
    },
  }
  it.each<[string, number | Error, IBulkInsertStrategy<Knex>, () => TNotes]>([
    ['a success', 500, drainingStrategy, () => sourceOf(numberedNotes('row', 500))],
    ['an empty source', 0, drainingStrategy, () => sourceOf([])],
    ['an insert that fails at once, while the source waits', failure, failingStrategy, () => openSource(numberedNotes('row', 3))],
    ['an insert that fails at once, with more rows ready', failure, failingStrategy, () => sourceOf(numberedNotes('row', 500))],
    ['an insert that fails later, while the source waits', failure, failingLaterStrategy, () => openSource(numberedNotes('row', 3))],
    ['an insert that fails later, with more rows ready', failure, failingLaterStrategy, () => sourceOf(numberedNotes('row', 500))],
    ['a failure of the source', failure, drainingStrategy, () => openSource(numberedNotes('row', 3)).destroy(failure)],
  ])('leaves no timer and no open source after %s', async (_end, outcome, strategy, open) => {
    vi.useRealTimers()
    const timers = watchTimers(FIVE_MINUTES)
    const source = open()

    const result = await repositoryWith(strategy)
      .bulkInsert(source)
      .catch((error: Error) => error)
    await new Promise(setImmediate)

    expect(result).toBe(outcome)
    expect({ ...timers(), isSourceDestroyed: source.destroyed }).toEqual({ made: 1, cleared: 1, isSourceDestroyed: true })
  })

  it('does not keep the process alive', async () => {
    vi.useRealTimers()
    const made = vi.spyOn(globalThis, 'setTimeout')
    const source = openSource(numberedNotes('row', 3))

    const call = repositoryWith(drainingStrategy).bulkInsert(source)
    await new Promise(setImmediate)
    const timers = made.mock.calls.flatMap(([, milliseconds], index) =>
      milliseconds === FIVE_MINUTES ? [made.mock.results[index].value as NodeJS.Timeout] : []
    )
    const keepAlive = timers.map((timer) => timer.hasRef())
    source.end()
    await call

    expect(keepAlive).toEqual([false])
  })

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])('refuses idleMs %s, and destroys the source', async (idleMs) => {
    const source = sourceOf(numberedNotes('row', 3))

    const error = await rejectionOf(repositoryWith(drainingStrategy).bulkInsert(source, { idleMs }))

    expect(error.message).toBe(`idleMs must be an integer from 1 to 2147483647, got ${idleMs}`)
    expect(source.destroyed).toBe(true)
  })
})
