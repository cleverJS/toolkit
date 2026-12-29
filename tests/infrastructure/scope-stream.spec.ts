import { addAbortSignal, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { collectGarbage, drain, firstRowOf, firstRowsOf, forEachRow, rejectionOf, settledWithin, sleep } from './support/calls'
import {
  ANSWER_MS,
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  FAILING_ROW,
  IRow,
  IServer,
  IStreamTarget,
  ITargetOptions,
  openServer,
  openTarget,
  ROWS,
  sentThrough,
  slowly,
  targets,
  TRows,
  wayNames,
  ways,
} from './support/streamTargets'

const TEST_MS = 30_000
const FIVE_MINUTES = 300_000
const divisionByZero = { postgresql: { code: '22012' }, mssql: { number: 8134 } }

async function readUntil(rows: TRows, count: number, then: (rows: TRows) => unknown): Promise<number> {
  let read = 0
  await forEachRow(rows, async () => {
    read += 1
    if (read === count) {
      await then(rows)
    }
  })
  return read
}

async function heapInUse(): Promise<number> {
  await collectGarbage()
  return process.memoryUsage().heapUsed
}

function listenersOn(target: IStreamTarget): number {
  return target.connections.reduce(
    (sum, connection) => sum + connection.eventNames().reduce((count, name) => count + connection.listenerCount(name), 0),
    0
  )
}

describe.each(targets)('a stream of one query outside a transaction, %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  afterEach(async () => {
    vi.restoreAllMocks()
    await target?.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function open(options?: ITargetOptions): Promise<IStreamTarget> {
    target = await openTarget([library, database], options)
    return target
  }

  describe.each(wayNames)('%s', (way) => {
    const read = ways[way]

    it.each([0, 1, 2, 999, 1000, 1001, 20_000])(
      'a result of %i rows arrives whole and in order, and the connection comes back',
      async (count) => {
        await open()

        const rows = (await drain(await read(target, { last: count }))) as IRow[]

        expect(rows.map(({ id }) => id)).toEqual(Array.from({ length: count }, (_value, index) => index + 1))
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      },
      TEST_MS
    )

    const failure = new Error('consumer failed')
    const stops: [string, (rows: TRows) => Promise<unknown>][] = [
      ['leaves the loop with break', (rows) => firstRowOf(rows)],
      [
        'throws in the loop',
        async (rows) => {
          const error = await rejectionOf(
            readUntil(rows, 5, () => {
              throw failure
            })
          )
          expect(error).toBe(failure)
        },
      ],
      [
        'calls destroy()',
        async (rows) => {
          expect(await rejectionOf(readUntil(rows, 5, (stream) => stream.destroy()))).toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
        },
      ],
      [
        'calls destroy() with an error',
        async (rows) => {
          expect(await rejectionOf(readUntil(rows, 5, (stream) => stream.destroy(failure)))).toBe(failure)
        },
      ],
      [
        'aborts the signal of the stream',
        async (rows) => {
          const controller = new AbortController()
          addAbortSignal(controller.signal, rows)
          expect(await rejectionOf(readUntil(rows, 5, () => controller.abort()))).toMatchObject({ name: 'AbortError' })
        },
      ],
      [
        'aborts its pipeline()',
        async (rows) => {
          const controller = new AbortController()
          const sink = slowly(1, ({ id }) => id === 5 && controller.abort())
          expect(await rejectionOf(pipeline(rows, sink, { signal: controller.signal }))).toMatchObject({ name: 'AbortError' })
        },
      ],
      [
        'fails later in the pipeline()',
        async (rows) => {
          const failing = new Transform({ objectMode: true, transform: (_row, _encoding, done) => done(failure) })
          expect(await rejectionOf(pipeline(rows, failing, slowly(0)))).toBe(failure)
        },
      ],
    ]

    describe.each(stops)('the reader %s', (_how, stop) => {
      it.each([10, ROWS])(
        'of %i rows: the connection comes back',
        async (last) => {
          await open()

          await settledWithin(ANSWER_MS, stop(await read(target, { last })))

          expect(await answerOf(target, server)).toEqual(ANSWERS)
        },
        TEST_MS
      )
    })

    it(
      'a query that fails on a late row gives the rows before it and its error, never a normal end',
      async () => {
        await open()
        const events: string[] = []
        const rows = await read(target, { from: 'ss_failing' })
        rows.on('end', () => events.push('end'))
        let last = 0

        const error = await rejectionOf(
          (async () => {
            for await (const { id } of rows) {
              last = id
            }
          })()
        )

        expect(error).toMatchObject(divisionByZero[database])
        expect(last).toBeLessThan(FAILING_ROW)
        expect(events).toEqual([])
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      },
      TEST_MS
    )

    it(
      'a reader that rests holds a bounded part of the result in memory',
      async () => {
        await open()
        await target.execute('select 1 as one')
        const before = await heapInUse()

        const rows = await read(target)
        await rows[Symbol.asyncIterator]().next()
        await sleep(1000)
        const held = (await heapInUse()) - before

        expect(held).toBeLessThan(5_000_000)
        rows.destroy()
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      },
      TEST_MS
    )

    it(
      'the reader calls a repository between two rows, pool of two: every call answers and every row arrives',
      async () => {
        await open({ poolSize: 2 })
        const counts: number[] = []

        const count = await readEvery500(await read(target, { last: 3000 }), async () => {
          counts.push(await target.repositories.ss_rows.count())
        })

        expect(count).toBe(3000)
        expect(counts).toEqual(Array(6).fill(ROWS))
      },
      TEST_MS
    )

    it(
      'five streams leave no listener on the connection',
      async () => {
        await open()
        await target.execute('select 1 as one')
        const before = listenersOn(target)

        for (const last of [10, 5000, 10, 5000]) {
          await drain(await read(target, { last }))
        }
        await firstRowOf(await read(target))

        expect(await answerOf(target, server)).toEqual(ANSWERS)
        expect(listenersOn(target)).toBe(before)
      },
      TEST_MS
    )

    it(
      'another query takes the connection while the reader still reads the rows it has: both work',
      async () => {
        await open()
        const rows = await read(target, { last: 300 })
        const other = sleep(100).then(() => target.execute('select count(*) as n from ss_rows a join ss_rows b on b.id = a.id'))
        let taken = 0

        await pipeline(
          rows,
          slowly(2, () => (taken += 1))
        )

        expect(taken).toBe(300)
        expect(Number((await other)[0].n)).toBe(ROWS)
        expect(target.connections).toHaveLength(1)
      },
      TEST_MS
    )

    it(
      'another query waits for the connection when the reader stops: it works',
      async () => {
        await open()
        const rows = await read(target)
        const other = target.execute('select count(*) as n from ss_rows')

        await firstRowOf(rows)

        expect(Number((await settledWithin(ANSWER_MS, other))[0].n)).toBe(ROWS)
        expect(target.connections).toHaveLength(1)
      },
      TEST_MS
    )
  })

  async function readEvery500(rows: TRows, visit: () => Promise<unknown>): Promise<number> {
    let count = 0
    await forEachRow(rows, async () => {
      count += 1
      if (count % 500 === 0) {
        await visit()
      }
    })
    return count
  }

  it('scope.stream() rejects with the error of a query that fails on its first row, and the connection is back', async () => {
    await open()

    const error = await rejectionOf(target.scope.stream(target.select({ from: 'ss_failing', first: FAILING_ROW })))

    expect(error).toMatchObject(divisionByZero[database])
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('scope.stream() rejects when the query cannot run at all, and the connection is back', async () => {
    await open()

    const error = await rejectionOf(target.scope.stream(target.raw('select * from ss_no_such_table')))

    expect(error.message).toMatch(/ss_no_such_table/)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('scope.stream() of an empty result resolves with the connection already back', async () => {
    await open()

    const rows = await target.scope.stream(target.select({ last: 0 }))
    const answer = await answerOf(target, server)

    expect(answer).toEqual(ANSWERS)
    expect(await drain(rows)).toEqual([])
  })

  it('the end of the rows comes only when the connection is back', async () => {
    await open()
    const rows = await target.scope.stream(target.select({ last: 3000 }))
    const atEnd = new Promise<number>((resolve, reject) => {
      rows.on('end', () => server.openWork(target.program).then(resolve, reject))
    })

    await drain(rows)

    expect(await atEnd).toBe(0)
  })

  it('repository.stream() destroyed right after the call: the connection comes back', async () => {
    await open()

    target.repositories.ss_rows.stream({}).destroy()

    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('repository.stream() destroyed while it waits for a connection sends nothing', async () => {
    await open()
    const holder = await target.scope.stream(target.select())
    const sent = sentThrough(target)
    const waiting = target.repositories.ss_failing.stream<IRow>({})
    const failure = rejectionOf(drain(waiting))

    waiting.destroy()
    holder.destroy()

    expect(await failure).toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(sent.at(-1)).toContain('select 1 as one')
    expect(sent.filter((text) => text.includes('ss_failing'))).toEqual([])
  })

  describe('the idle limit', () => {
    describe.each(wayNames)('of %s', (way) => {
      it.each([300, ROWS])('nobody reads a result of %i rows: it fails with ERR_STREAM_IDLE and the connection comes back', async (last) => {
        await open()
        const rows = await ways[way](target, { last, idleMs: 200 })
        const failed = new Promise<Error>((resolve) => rows.on('error', resolve))
        await vi.waitFor(() => expect(rows.readableLength).toBeGreaterThan(0))

        const next = await answerOf(target, server)
        const error = await settledWithin(ANSWER_MS, failed)

        expect(next).toEqual(ANSWERS)
        expect(error).toMatchObject({ code: 'ERR_STREAM_IDLE', message: 'No row was taken for 200 ms, so the read was stopped' })
        expect(rows.destroyed).toBe(true)
      })

      it('nobody reads a result of 0 rows: it ends without an error and closes', async () => {
        await open()
        const events: string[] = []
        const rows = await ways[way](target, { last: 0, idleMs: 200 })
        const closed = new Promise((resolve) => rows.on('close', resolve))
        rows.on('end', () => events.push('end')).on('error', () => events.push('error'))

        await settledWithin(ANSWER_MS, closed)

        expect(events).toEqual(['end'])
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      })

      it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648, '5'])('idleMs %s is refused, and nothing is sent', async (idleMs) => {
        await open()

        const error = await rejectionOf(ways[way](target, { idleMs: idleMs as number }))

        expect(error.message).toBe(`idleMs must be an integer from 1 to 2147483647, got ${idleMs}`)
        expect(target.connections).toHaveLength(0)
      })
    })

    it('a reader that starts after the limit gets the error, not a normal end', async () => {
      await open()
      const rows = await target.scope.stream(target.select(), { idleMs: 100 })
      await sleep(300)

      expect(await rejectionOf(drain(rows))).toMatchObject({ code: 'ERR_STREAM_IDLE' })
    })

    it(
      'a slow reader that goes on taking rows for longer than the limit gets every row',
      async () => {
        await open()
        const rows = await target.scope.stream(target.select({ last: 1200 }), { idleMs: 300 })
        const started = performance.now()
        let taken = 0

        await pipeline(
          rows,
          slowly(1, () => (taken += 1))
        )

        expect(taken).toBe(1200)
        expect(performance.now() - started).toBeGreaterThan(900)
      },
      TEST_MS
    )

    it(
      'a reader that takes one row at a time, each just within the limit, is not cut',
      async () => {
        await open()
        const rows = await target.scope.stream(target.select({ last: ROWS }), { idleMs: 400 })
        const reader = rows[Symbol.asyncIterator]()

        for (let id = 1; id <= 8; id++) {
          expect((await reader.next()).value).toMatchObject({ id })
          await sleep(200)
        }

        await reader.return?.()
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      },
      TEST_MS
    )

    it(
      'the database that takes longer than the limit for its first row is not cut',
      async () => {
        await open()
        const blocker = await openTarget([library, database])
        const lock = database === 'postgresql' ? 'lock table ss_notes in access exclusive mode' : 'select * from ss_notes with (tablockx, holdlock)'
        let release = (): void => undefined
        const held = new Promise<void>((resolve) => (release = resolve))
        await new Promise<void>((locked) => {
          void blocker.scope.transaction(async () => {
            await blocker.execute(lock)
            locked()
            await held
          })
        })

        const pending = target.scope.stream(target.raw('select count(*) as n from ss_notes'), { idleMs: 100 })
        await sleep(500)
        release()

        expect(await drain(await pending)).toHaveLength(1)
        await blocker.close()
      },
      TEST_MS
    )

    it('repository.stream() has a limit of five minutes', async () => {
      await open()
      const timers = vi.spyOn(globalThis, 'setTimeout')
      const rows = target.repositories.ss_rows.stream<IRow>({})
      const reader = rows[Symbol.asyncIterator]()
      await reader.next()
      await vi.waitFor(() => expect(rows.readableLength).toBeGreaterThan(0))
      const limit = timers.mock.calls.find(([, milliseconds]) => milliseconds === FIVE_MINUTES)

      ;(limit?.[0] as () => void)()

      expect(
        await rejectionOf(
          (async () => {
            while (!(await reader.next()).done);
          })()
        )
      ).toMatchObject({ code: 'ERR_STREAM_IDLE' })
      expect(await answerOf(target, server)).toEqual(ANSWERS)
    })
  })

  it(
    'sixty streams in a pool of three, stopped at random: every connection comes back',
    async () => {
      await open({ poolSize: 3 })
      const outcomes = await settledWithin(
        20_000,
        Promise.all(
          Array.from({ length: 60 }, async (_value, index) => {
            const way = ways[wayNames[index % 2]]
            const last = [10, 1500, ROWS][index % 3]
            const stopAt = 1 + ((index * 7919) % 2500)
            const rows = await way(target, { last })
            const taken = await firstRowsOf(rows, stopAt)
            return taken.length === Math.min(stopAt, last)
          })
        )
      )

      expect(outcomes).toEqual(Array(60).fill(true))
      await vi.waitFor(async () => expect(await server.openWork(target.program)).toBe(0), ANSWER_MS)
      const answers = await Promise.all([1, 2, 3].map(() => settledWithin(ANSWER_MS, target.execute('select 1 as one'))))
      expect(answers).toEqual(Array(3).fill([{ one: 1 }]))
      expect(target.connections.length).toBeLessThanOrEqual(3)
    },
    TEST_MS
  )
})
