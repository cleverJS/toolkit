import { once } from 'events'
import { createServer, get, ServerResponse } from 'http'
import { AddressInfo } from 'net'
import { PassThrough, Writable, WritableOptions } from 'stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as root from '../../src'
import * as entry from '../../src/streams'
import { rejectionOf, settledWithin } from '../infrastructure/support/calls'

const { writeRow } = entry

const ANSWER_MS = 1000
const failure = new Error('consumer failed')
const ENDED = { code: 'ERR_STREAM_WRITE_AFTER_END', message: 'The stream was ended, no more rows can be written' }
const CLOSED = { code: 'ERR_STREAM_PREMATURE_CLOSE', message: 'The stream was closed, no more rows can be written' }

type TFinishWrite = (error?: Error) => void

interface IStop {
  options?: WritableOptions
  stop: (stream: Writable, finishWrite: TFinishWrite) => unknown
  expected: object
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function neverFinishing(options: WritableOptions = {}): Writable {
  return new Writable({ objectMode: true, highWaterMark: 1, write: () => undefined, ...options })
}

function finishingWhenTold(options: WritableOptions = {}): { stream: Writable; finishWrite: TFinishWrite; received: unknown[] } {
  const waiting: TFinishWrite[] = []
  const received: unknown[] = []
  const write: WritableOptions['write'] = (row, _encoding, done) => {
    received.push(row)
    waiting.push(done)
  }
  return { stream: neverFinishing({ ...options, write }), finishWrite: (error) => waiting.shift()?.(error), received }
}

function listenersOf(stream: Writable): Record<string, number> {
  return Object.fromEntries(stream.eventNames().map((name) => [String(name), stream.listenerCount(name)]))
}

async function isWaiting(call: Promise<void>): Promise<boolean> {
  const state = { settled: false }
  const settled = (): void => {
    state.settled = true
  }
  call.then(settled, settled)
  await tick()
  await tick()
  return !state.settled
}

function refusalOf(call: Promise<void>): Promise<Error> {
  return settledWithin(ANSWER_MS, rejectionOf(call))
}

const modes = {
  'object mode': { options: { objectMode: true, highWaterMark: 1 }, row: { code: 'a' }, expected: { code: 'a' } },
  'byte mode': { options: { objectMode: false, highWaterMark: 4 }, row: 'a;b;c\n', expected: Buffer.from('a;b;c\n') },
}

describe('@cleverjs/toolkit/streams', () => {
  it('gives its helpers and the same peekAndReplayStream() as the package root', () => {
    expect(new Set(Object.keys(entry))).toEqual(new Set(['StreamLimit', 'inBatches', 'peekAndReplayStream', 'readLines', 'writeRow']))
    expect(entry.peekAndReplayStream).toBe(root.peekAndReplayStream)
  })
})

describe.each(Object.entries(modes))('writeRow() in %s', (_mode, { options, row, expected }) => {
  it('does not wait while the buffer has room, even if the stream never finishes a write', async () => {
    const stream = neverFinishing({ ...options, highWaterMark: 100 })

    await settledWithin(ANSWER_MS, writeRow(stream, row))

    expect(stream.writableLength).toBeGreaterThan(0)
  })

  it('does not wait when a replaced write() returns nothing', async () => {
    const stream = neverFinishing({ ...options, highWaterMark: 100 })
    const write = stream.write.bind(stream) as (row: unknown) => boolean
    stream.write = ((written: unknown) => {
      write(written)
    }) as unknown as Writable['write']

    await settledWithin(ANSWER_MS, writeRow(stream, row))

    expect(stream.writableLength).toBeGreaterThan(0)
  })

  it('waits while the buffer is full and goes on when the consumer has read', async () => {
    const { stream, finishWrite, received } = finishingWhenTold(options)
    const before = listenersOf(stream)

    const call = writeRow(stream, row)
    expect(await isWaiting(call)).toBe(true)
    finishWrite()
    await settledWithin(ANSWER_MS, call)

    expect(received).toEqual([expected])
    expect(listenersOf(stream)).toEqual(before)
  })

  it('rejects when the consumer closes the stream during the wait', async () => {
    const stream = neverFinishing(options)
    const call = writeRow(stream, row)
    expect(await isWaiting(call)).toBe(true)
    stream.destroy()

    expect(await refusalOf(call)).toMatchObject(CLOSED)
  })
})

describe('writeRow() on a stream that takes no more rows', () => {
  const ends: Record<string, { end: (stream: Writable) => unknown; expected: object }> = {
    'was closed': { end: (stream) => stream.destroy(), expected: CLOSED },
    'was closed with an error': { end: (stream) => stream.on('error', () => undefined).destroy(failure), expected: failure },
    'was ended and has finished': { end: (stream) => stream.end(), expected: ENDED },
    'was ended and still writes its last row': { end: (stream) => stream.end({ code: 'last' }), expected: ENDED },
  }

  it.each(Object.entries(ends))('rejects without writing when the stream %s before the call', async (_name, { end, expected }) => {
    const stream = neverFinishing()
    end(stream)
    await tick()
    const before = listenersOf(stream)
    const write = vi.spyOn(stream, 'write')
    const destroyed = stream.destroyed

    expect(await refusalOf(writeRow(stream, { code: 'late' }))).toMatchObject(expected)
    await tick()

    expect(write).not.toHaveBeenCalled()
    expect(stream.destroyed).toBe(destroyed)
    expect(listenersOf(stream)).toEqual(before)
  })

  it('rejects with the error of an earlier write when the stream stays open after it', async () => {
    const { stream, finishWrite } = finishingWhenTold({ autoDestroy: false, highWaterMark: 10 })
    stream.on('error', () => undefined)
    await writeRow(stream, { code: 'a' })
    finishWrite(failure)
    await tick()

    expect(await refusalOf(writeRow(stream, { code: 'b' }))).toBe(failure)
  })

  it('rejects a row that the stream cannot take, and the stream stays usable', async () => {
    const stream = new PassThrough({ objectMode: false })

    expect(await refusalOf(writeRow(stream, { code: 'a' }))).toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' })
    await writeRow(stream, 'a')

    expect(String(stream.read())).toBe('a')
  })
})

describe('writeRow() when the stream stops during the call', () => {
  const stops: Record<string, IStop> = {
    'is closed': { stop: (stream) => stream.destroy(), expected: CLOSED },
    'is closed with an error': { stop: (stream) => stream.destroy(failure), expected: failure },
    'fails to write': { stop: (_stream, finishWrite) => finishWrite(failure), expected: failure },
    'fails to write and stays open': {
      options: { autoDestroy: false },
      stop: (_stream, finishWrite) => finishWrite(failure),
      expected: failure,
    },
    'is ended by someone else and stays open': {
      options: { autoDestroy: false },
      stop: (stream, finishWrite) => {
        stream.end()
        finishWrite()
      },
      expected: ENDED,
    },
  }

  it.each(Object.entries(stops))('rejects a waiting call when the stream %s', async (_name, { options, stop, expected }) => {
    const { stream, finishWrite } = finishingWhenTold(options)
    const before = listenersOf(stream)
    const call = writeRow(stream, { code: 'a' })
    expect(await isWaiting(call)).toBe(true)
    stop(stream, finishWrite)

    expect(await refusalOf(call)).toMatchObject(expected)
    expect(listenersOf(stream)).toEqual(before)
  })

  it('leaves a stream open that failed and does not close itself', async () => {
    const { stream, finishWrite } = finishingWhenTold({ autoDestroy: false })
    const call = writeRow(stream, { code: 'a' })
    finishWrite(failure)
    await refusalOf(call)
    await tick()

    expect(stream).toMatchObject({ destroyed: false, writableEnded: false })
  })

  it('takes the error event of a write that fails at once, so that it does not stop the process', async () => {
    const stream = neverFinishing({ highWaterMark: 10, write: (_row, _encoding, done) => done(failure) })
    const before = listenersOf(stream)
    const emit = vi.spyOn(stream, 'emit')

    expect(await refusalOf(writeRow(stream, { code: 'a' }))).toBe(failure)
    await tick()

    const errorEvents = emit.mock.results.filter((_result, index) => emit.mock.calls.at(index)?.[0] === 'error')
    expect(errorEvents).toEqual([{ type: 'return', value: true }])
    expect(listenersOf(stream)).toEqual(before)
  })

  it('rejects when the consumer closes the stream while it takes the row', async () => {
    const stream = new PassThrough({ objectMode: true })
    stream.on('data', () => stream.destroy())
    await tick()

    expect(await refusalOf(writeRow(stream, { code: 'a' }))).toMatchObject(CLOSED)
  })

  it('rejects when the client of an http response leaves', async () => {
    const server = createServer().listen(0, '127.0.0.1')
    await once(server, 'listening')
    const request = get({ host: '127.0.0.1', port: (server.address() as AddressInfo).port }, (response) => {
      response.once('readable', () => request.destroy())
    })
    request.on('error', () => undefined)
    const [, response] = (await once(server, 'request')) as [unknown, ServerResponse]
    const writeUntilRefused = async (): Promise<void> => {
      const deadline = Date.now() + ANSWER_MS
      while (Date.now() < deadline) {
        await writeRow(response, 'x'.repeat(65536))
      }
    }

    try {
      expect(await refusalOf(writeUntilRefused())).toMatchObject(CLOSED)
    } finally {
      server.close()
    }
  })
})

describe('the idle limit of writeRow()', () => {
  const FIVE_MINUTES = 300_000

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['five minutes by default', undefined, FIVE_MINUTES],
    ['the given limit', { idleMs: 50 }, 50],
  ])('rejects with ERR_STREAM_IDLE after %s, and leaves the stream open and without listeners', async (_name, options, limit) => {
    const { stream, finishWrite } = finishingWhenTold()
    const before = listenersOf(stream)
    const seen: { error?: Error } = {}

    const call = writeRow(stream, { code: 'a' }, options).catch((error: Error) => (seen.error = error))
    await vi.advanceTimersByTimeAsync(limit - 1)
    expect(seen).toEqual({})
    await vi.advanceTimersByTimeAsync(1)
    await call

    expect(seen.error).toMatchObject({ code: 'ERR_STREAM_IDLE', message: `The stream took no row for ${limit} ms` })
    expect(stream).toMatchObject({ destroyed: false, writableEnded: false })
    expect(listenersOf(stream)).toEqual(before)
    finishWrite()
  })

  it('makes no timer while the stream has room', async () => {
    const stream = neverFinishing({ highWaterMark: 100 })

    await writeRow(stream, { code: 'a' })

    expect(vi.getTimerCount()).toBe(0)
  })

  it.each<[string, (stream: Writable, finishWrite: TFinishWrite) => unknown]>([
    ['the stream has room again', (_stream, finishWrite) => finishWrite()],
    ['the stream is closed', (stream) => stream.destroy()],
    ['the stream fails', (stream) => stream.destroy(failure)],
  ])('leaves no timer when %s', async (_name, end) => {
    const { stream, finishWrite } = finishingWhenTold()

    const call = writeRow(stream, { code: 'a' }).catch(() => undefined)
    expect(vi.getTimerCount()).toBe(1)
    end(stream, finishWrite)
    await vi.advanceTimersByTimeAsync(0)
    await call

    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not keep the process alive', async () => {
    vi.useRealTimers()
    const made = vi.spyOn(globalThis, 'setTimeout')
    const { stream, finishWrite } = finishingWhenTold()

    const call = writeRow(stream, { code: 'a' })
    const timer = made.mock.results[0].value as NodeJS.Timeout
    const keepsAlive = timer.hasRef()
    finishWrite()
    await call

    expect(keepsAlive).toBe(false)
    vi.restoreAllMocks()
  })

  it.each([0, -1, 1.5, NaN, Infinity, 2_147_483_648])('refuses idleMs %s and writes nothing', async (idleMs) => {
    const { stream, received } = finishingWhenTold()

    await expect(writeRow(stream, { code: 'a' }, { idleMs })).rejects.toThrow(`idleMs must be an integer from 1 to 2147483647, got ${idleMs}`)

    expect(received).toEqual([])
  })
})

function numbered(count: number): { rows: AsyncGenerator<number>; taken: () => number; closed: () => boolean } {
  const state = { taken: 0, closed: false }
  async function* generate(): AsyncGenerator<number> {
    try {
      while (state.taken < count) {
        await Promise.resolve()
        state.taken += 1
        yield state.taken
      }
    } finally {
      state.closed = true
    }
  }
  return { rows: generate(), taken: () => state.taken, closed: () => state.closed }
}

async function copy(rows: AsyncIterable<number>, stream: Writable): Promise<void> {
  for await (const row of rows) {
    await writeRow(stream, row)
  }
}

describe('writeRow() for each row of a source', () => {
  it('hands 10 000 rows to a slow consumer in order and leaves no listener', async () => {
    const received: number[] = []
    const longest = { buffer: 0 }
    const stream = neverFinishing({
      highWaterMark: 16,
      write: (row: number, _encoding, done) => {
        received.push(row)
        longest.buffer = Math.max(longest.buffer, stream.writableLength)
        setImmediate(done)
      },
    })
    const before = listenersOf(stream)

    await copy(numbered(10_000).rows, stream)
    expect(listenersOf(stream)).toEqual(before)
    stream.end()
    await once(stream, 'finish')

    expect(received).toEqual(Array.from({ length: 10_000 }, (_value, index) => index + 1))
    expect(longest.buffer).toBeLessThanOrEqual(16)
  })

  const leaves: Record<string, { error?: Error; expected: object }> = {
    'without an error': { expected: CLOSED },
    'with an error': { error: failure, expected: failure },
  }

  it.each(Object.entries(leaves))('stops at the row after which the consumer left %s', async (_name, { error, expected }) => {
    const stream = neverFinishing({
      highWaterMark: 16,
      write: (row: number, _encoding, done) => {
        done()
        if (row === 5) {
          stream.destroy(error)
        }
      },
    })
    stream.on('error', () => undefined)
    const source = numbered(1000)

    expect(await refusalOf(copy(source.rows, stream))).toMatchObject(expected)
    expect({ taken: source.taken(), closed: source.closed() }).toEqual({ taken: 5, closed: true })
  })

  it.each(Object.entries(leaves))('stops when the consumer leaves between two rows %s', async (_name, { error, expected }) => {
    const stream = neverFinishing({ highWaterMark: 16 })
    stream.on('error', () => undefined)
    const source = numbered(1000)
    async function* leavingAfterRowFive(): AsyncGenerator<number> {
      for await (const row of source.rows) {
        yield row
        if (row === 5) {
          stream.destroy(error)
          await tick()
        }
      }
    }

    expect(await refusalOf(copy(leavingAfterRowFive(), stream))).toMatchObject(expected)
    expect({ taken: source.taken(), closed: source.closed() }).toEqual({ taken: 6, closed: true })
  })

  it.each(Object.entries(leaves))('stops at the row it waits with when the consumer leaves %s', async (_name, { error, expected }) => {
    const stream = neverFinishing({ highWaterMark: 5 })
    const source = numbered(1000)
    const copied = copy(source.rows, stream)
    expect(await isWaiting(copied)).toBe(true)
    stream.destroy(error)

    expect(await refusalOf(copied)).toMatchObject(expected)
    expect({ taken: source.taken(), closed: source.closed() }).toEqual({ taken: 5, closed: true })
  })
})
