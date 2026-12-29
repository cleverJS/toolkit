import { EventEmitter, once } from 'node:events'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { TransactionLevel } from '../../src/infrastructure/scope/TransactionLevel'
import { cursorRows, ICursorSql, mssqlCursor, postgresCursor } from '../../src/infrastructure/stream/cursorRows'
import { knexRows } from '../../src/infrastructure/stream/knexRows'
import { libraryRows, RowStream, TBatches, TReadBatches } from '../../src/infrastructure/stream/RowStream'

import { drain, gate, rejectionOf, sleep } from './support/calls'

async function* batchesOf(...batches: unknown[][]): TBatches {
  for (const batch of batches) {
    await Promise.resolve()
    yield batch
  }
}

describe('the rows of a stream', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('a batch that arrives after the reader has gone is no normal end', async () => {
    const batch = gate()
    const rows = new RowStream(async function* () {
      yield [1]
      await batch.opened
    })
    await rows.opened()
    const read = rejectionOf(drain(rows))
    await sleep(5)

    rows.destroy()
    batch.open()

    expect(await read).toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
    expect(rows.readableEnded).toBe(false)
  })

  it('a server that does not confirm the end keeps the reader waiting for two seconds, and the connection for longer', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    const rows = new RowStream(async function* () {
      try {
        yield [1]
      } finally {
        await new Promise(() => undefined)
      }
    })
    await rows.opened()
    void rows.released.then(() => seen.push('released'))
    rows.on('close', () => seen.push('close'))

    rows.destroy()
    await vi.advanceTimersByTimeAsync(1900)
    expect(seen).toEqual([])
    await vi.advanceTimersByTimeAsync(200)

    expect(seen).toEqual(['close'])
  })

  it('the end comes only after the connection has been given back', async () => {
    const connection = gate()
    const events: string[] = []
    const rows = new RowStream(async function* () {
      try {
        yield [1]
      } finally {
        await connection.opened
        events.push('connection back')
      }
    })
    rows.on('end', () => events.push('end'))

    const read = drain(rows)
    await sleep(10)
    expect(events).toEqual([])
    connection.open()

    expect(await read).toEqual([1])
    expect(events).toEqual(['connection back', 'end'])
  })

  it('leaves out rows that are null after the mapping, and goes on after a batch that has no other', async () => {
    const rows = new RowStream(
      () => batchesOf([1, 2], [2, 2], [], [3]),
      {},
      (row) => (row === 2 ? null : row)
    )

    expect(await drain(rows)).toEqual([1, 3])
  })

  it('an error of the mapping ends the stream and the read', async () => {
    const failure = new Error('mapper failed')
    const ended = vi.fn()
    const rows = new RowStream(
      async function* () {
        try {
          yield* batchesOf([1, 2, 3])
        } finally {
          ended()
        }
      },
      {},
      (row) => {
        if (row === 2) {
          throw failure
        }
        return row
      }
    )

    expect(await rejectionOf(drain(rows))).toBe(failure)
    expect(ended).toHaveBeenCalledTimes(1)
  })

  it('a listener that throws while a row arrives ends the stream with its error', async () => {
    const failure = new Error('listener failed')
    const rows = new RowStream(async function* () {
      await sleep(5)
      yield [1]
    })
    rows.on('data', () => {
      throw failure
    })

    const [error] = (await once(rows, 'error')) as [Error]

    expect(error).toBe(failure)
  })

  it('a stream nobody listens to does not keep the process alive', () => {
    const made = vi.spyOn(globalThis, 'setTimeout')

    const rows = new RowStream(() => batchesOf([1]))

    expect((made.mock.results[0].value as NodeJS.Timeout).hasRef()).toBe(false)
    rows.destroy()
  })

  it('a batch that arrives late gives the reader the whole idle limit again', async () => {
    vi.useFakeTimers()
    const batch = gate()
    const rows = new RowStream(
      async function* () {
        await batch.opened
        yield [1, 2]
      },
      { idleMs: 1000 }
    )

    await vi.advanceTimersByTimeAsync(900)
    batch.open()
    await rows.opened()
    await vi.advanceTimersByTimeAsync(900)

    expect(rows.destroyed).toBe(false)
    expect(rows.read()).toBe(1)

    const failure = rejectionOf(new Promise((_resolve, reject) => rows.on('error', reject)))
    await vi.advanceTimersByTimeAsync(1100)
    expect(await failure).toMatchObject({ code: 'ERR_STREAM_IDLE' })
  })

  describe.each<[string, unknown[][]]>([
    ['without rows', []],
    ['whose rows are all null after the mapping', [[1, 2], [3]]],
  ])('a result %s that nobody reads', (_name, batches) => {
    const mapRow = (): null => null
    const open = (): RowStream => new RowStream(() => batchesOf(...batches), { idleMs: 1000 }, mapRow)

    it('ends after the idle limit and closes, without an error', async () => {
      vi.useFakeTimers()
      const events: string[] = []
      const rows = open()
      for (const event of ['end', 'error', 'close']) {
        rows.on(event, () => events.push(event))
      }

      await vi.advanceTimersByTimeAsync(900)
      expect(events).toEqual([])
      await vi.advanceTimersByTimeAsync(200)

      expect(events).toEqual(['end', 'close'])
    })

    it.each<[string, (rows: RowStream) => Promise<unknown[]>]>([
      ['for await', drain],
      [
        'pipeline()',
        async (rows) => {
          const received: unknown[] = []
          const write = (row: unknown, _encoding: string, done: () => void): void => {
            received.push(row)
            done()
          }
          await pipeline(rows, new Writable({ objectMode: true, write }))
          return received
        },
      ],
    ])('gives an empty result to a %s that comes after the idle limit', async (_reader, read) => {
      vi.useFakeTimers()
      const rows = open()
      await vi.advanceTimersByTimeAsync(1100)
      expect(rows.closed).toBe(true)

      expect(await read(rows)).toEqual([])
    })
  })

  it('a query that still runs is not ended by the idle limit, also when all its rows so far were left out', async () => {
    vi.useFakeTimers()
    const batch = gate()
    const rows = new RowStream(
      async function* () {
        yield [1]
        await batch.opened
        yield [2]
      },
      { idleMs: 1000 },
      (row) => (row === 1 ? null : row)
    )

    await vi.advanceTimersByTimeAsync(5000)
    expect(rows.isOpen).toBe(true)
    batch.open()

    expect(await drain(rows)).toEqual([2])
  })

  it('a reader that still works on the last row when the query ends, for longer than the idle limit, gets a normal end', async () => {
    vi.useFakeTimers()
    const queryEnd = gate()
    const rows = new RowStream(
      async function* () {
        yield [1]
        await queryEnd.opened
      },
      { idleMs: 1000 }
    )
    const reader = rows[Symbol.asyncIterator]()
    expect(await reader.next()).toEqual({ done: false, value: 1 })
    queryEnd.open()

    await vi.advanceTimersByTimeAsync(5000)

    expect(rows.closed).toBe(true)
    expect(await reader.next()).toEqual({ done: true, value: undefined })
  })

  it.each<[string, (rows: RowStream) => Promise<unknown>]>([
    ['read to its end', (rows) => drain(rows)],
    [
      'stopped early',
      async (rows) => {
        await rows.opened()
        rows.destroy()
        await rows.released
      },
    ],
  ])('a stream that was %s leaves no idle timer behind that keeps it in memory', async (_how, end) => {
    vi.useFakeTimers()
    const rows = new RowStream(() => batchesOf([1, 2]), { idleMs: 1000 })

    await end(rows)
    await vi.advanceTimersByTimeAsync(5000)

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the end of the rows of a server cursor', () => {
  async function readOver(cursor: ICursorSql, batches: unknown[][]): Promise<{ rows: unknown[]; left: number; closed: string }> {
    const left = [...batches]
    let last = ''
    const connection = {
      run: (statement: string) => {
        last = statement
        return Promise.resolve({ rows: [{ handle: 7 }] })
      },
      fetch: () => {
        const rows = left.shift() ?? []
        return Promise.resolve({ received: rows.length, rows })
      },
    }
    const rows = new RowStream(() => cursorRows(connection, cursor, { sql: 'select 1', parameters: [] }))
    return { rows: await drain(rows), left: left.length, closed: last }
  }

  it('SQL Server gives a short batch before the last one: the read goes on until a batch is empty', async () => {
    expect(await readOver(mssqlCursor(), [[1], [2, 3], [4], [5, 6], []])).toEqual({
      rows: [1, 2, 3, 4, 5, 6],
      left: 0,
      closed: 'exec sp_cursorclose 7',
    })
  })

  it('PostgreSQL promises that only the last batch is short: nothing is fetched after it', async () => {
    expect(await readOver(postgresCursor(false), [[1], [2, 3], []])).toEqual({ rows: [1, 2, 3], left: 1, closed: 'commit' })
  })
})

describe('a request of Knex on SQL Server whose connection is lost while its rows flow', () => {
  class FlowingRequest extends EventEmitter {
    public paused = false

    public constructor(
      _sql: string,
      public readonly complete: (error: Error) => void
    ) {
      super()
    }

    public pause(): void {
      this.paused = true
    }

    public resume(): void {
      this.paused = false
    }
  }

  it('is paused, because tedious 20.6 stops the process when it reads such a response to its end', async () => {
    const sent: FlowingRequest[] = []
    const client = {
      dialect: 'mssql',
      driver: { Request: FlowingRequest },
      acquireConnection: () => Promise.resolve({ execSql: (request: FlowingRequest) => sent.push(request) }),
      releaseConnection: () => Promise.resolve(),
      emit: () => true,
      _assignBindings: () => undefined,
      processResponse: ({ response }: { response: unknown[] }) => response,
      postProcessResponse: (rows: unknown[]) => rows,
    }
    const query = { method: 'select', toNative: () => ({ sql: 'select 1', bindings: [] }) }
    const builder = { toSQL: () => query, queryContext: () => undefined }
    const rows = new RowStream(knexRows({ client } as never, builder, undefined) as TReadBatches)
    const read = rejectionOf(drain(rows))
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    sent[0].emit('row', [1])
    expect(sent[0].paused).toBe(false)

    sent[0].complete(new Error('socket hang up'))

    expect(sent[0].paused).toBe(true)
    expect((await read).message).toBe('socket hang up')
    expect(sent[0].paused).toBe(true)
  })
})

describe('the rows of a library stream on another database', () => {
  function countingSource(count: number): { open: () => AsyncIterable<number>; read: () => number } {
    let read = 0
    return {
      read: () => read,
      open: async function* () {
        while (read < count) {
          await Promise.resolve()
          read += 1
          yield read
        }
      },
    }
  }

  it.each([
    ['outside a transaction the rest is not read', false, 1000],
    ['inside a transaction the rest is read before the next call', true, 5000],
  ])('stopped early: %s', async (_name, isInTransaction, most) => {
    const source = countingSource(5000)
    const rows = new RowStream(libraryRows(source.open, isInTransaction))
    await rows.opened()

    rows.destroy()
    await rows.released

    expect(source.read()).toBeLessThanOrEqual(most)
    expect(source.read() === 5000).toBe(isInTransaction)
  })

  it.each([
    ['outside a transaction', false],
    ['inside a transaction', true],
  ])('stopped early %s: the stream of the library is closed, so its connection goes back', async (_name, isInTransaction) => {
    const events: string[] = []
    const rows = new RowStream(
      libraryRows(async function* () {
        try {
          yield* countingSource(5000).open()
        } finally {
          events.push('closed')
        }
      }, isInTransaction)
    )
    await rows.opened()

    rows.destroy()
    await rows.released

    expect(events).toEqual(['closed'])
  })

  it('inside a transaction other calls are refused while it is open, and wait after a stop until the rest is read', async () => {
    const source = countingSource(5000)
    const level = new (class extends TransactionLevel {})()
    const open = (): RowStream => TransactionLevel.openStream(level, libraryRows(source.open, true), (row) => row)

    const rows = open()
    expect(await rejectionOf(level.admitCall())).toMatchObject({ code: 'ERR_STREAM_OPEN' })
    expect(await rejectionOf(level.runNested(() => Promise.resolve()))).toMatchObject({ code: 'ERR_STREAM_OPEN' })
    expect(open).toThrow(expect.objectContaining({ code: 'ERR_STREAM_OPEN' }))
    rows.destroy()
    await level.admitCall()

    expect(source.read()).toBe(5000)
  })

  it('a transaction that has failed already says so first, also while a stream is open', async () => {
    const level = new (class extends TransactionLevel {})()
    const open = (): RowStream => TransactionLevel.openStream(level, libraryRows(countingSource(5000).open, true), (row) => row)
    const rows = open()
    const cause = new Error('an earlier call failed')

    level.fail(cause)

    expect(await rejectionOf(level.admitCall())).toMatchObject({ name: 'TransactionRolledBackError', cause })
    expect(open).toThrow(expect.objectContaining({ name: 'TransactionRolledBackError', cause }))
    rows.destroy()
  })

  it('a transaction that has failed already says so first, also while a bulkInsert() runs', async () => {
    const level = new (class extends TransactionLevel {})()
    const mayEnd = gate()
    const cause = new Error('an earlier call failed')
    const inserted = level.runBulkInsert(() => mayEnd.opened)

    expect(await rejectionOf(level.admitCall())).toMatchObject({ code: 'ERR_BULK_INSERT_OPEN' })
    level.fail(cause)
    expect(await rejectionOf(level.admitCall())).toMatchObject({ name: 'TransactionRolledBackError', cause })

    mayEnd.open()
    await inserted
  })
})
