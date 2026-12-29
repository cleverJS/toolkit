import { once } from 'events'
import { Readable } from 'stream'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { RowStream, TBatches } from '../../src/infrastructure/stream/RowStream'
import { inBatches, StreamLimit } from '../../src/streams'
import { gate, rejectionOf } from '../infrastructure/support/calls'

const failure = new Error('query failed')
const FULL = { code: 'ERR_TOO_MANY_STREAMS' }
const rows = (): Readable => Readable.from([1, 2, 3])

async function* noBatches(): TBatches {}

function expectFreePlaces(limit: StreamLimit, count: number): void {
  const opened = Array.from({ length: count }, () => limit.open(rows))
  expect(opened).toHaveLength(count)
  expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))
}

describe('StreamLimit', () => {
  it('opens max streams and refuses the next one without opening it', () => {
    const limit = new StreamLimit(2)
    limit.open(rows)
    limit.open(rows)
    let isOpened = false
    const open = (): Readable => {
      isOpened = true
      return rows()
    }

    expect(() => limit.open(open)).toThrow(expect.objectContaining({ ...FULL, message: 'No more than 2 streams may be open at a time' }))
    expect(isOpened).toBe(false)
  })

  it('refuses with the error of the caller', async () => {
    const limit = new StreamLimit(1, { error: () => failure })
    limit.open(rows)

    expect(() => limit.open(rows)).toThrow(failure)
    expect(await rejectionOf(limit.run(() => Promise.resolve()))).toBe(failure)
  })

  it.each([0, -1, 1.5, NaN, Infinity])('refuses max = %s', (max) => {
    expect(() => new StreamLimit(max)).toThrow(`max must be a positive integer, got ${max}`)
  })
})

describe('StreamLimit.open()', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each<[string, (stream: Readable) => unknown]>([
    ['was read to its end', (stream) => stream.resume()],
    ['failed', (stream) => stream.on('error', () => undefined).destroy(failure)],
    ['was destroyed before anybody read it', (stream) => stream.destroy()],
  ])('gives the place back once when the stream %s', async (_name, end) => {
    const limit = new StreamLimit(2)
    limit.open(rows)
    const stream = limit.open(rows)
    const closed = new Promise((resolve) => stream.once('close', resolve))
    end(stream)
    await closed

    expectFreePlaces(limit, 1)
  })

  it('keeps the place until the stream is closed, not only destroyed', async () => {
    const limit = new StreamLimit(1)
    const { opened: released, open: release } = gate()
    const stream = limit.open(() => new Readable({ destroy: (_error, done) => void released.then(() => done(null)) }))
    stream.destroy()
    expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))

    release()
    await once(stream, 'close')
    expectFreePlaces(limit, 1)
  })

  it.each<[string, (stream: RowStream) => unknown]>([
    ['nobody reads it', () => undefined],
    ['the answer made of it is destroyed before its first read', (stream) => Readable.from(inBatches(stream, 10)).destroy()],
  ])('gives the place of a database result without rows back after its idle limit when %s', async (_name, leave) => {
    vi.useFakeTimers()
    const limit = new StreamLimit(1)
    leave(limit.open(() => new RowStream(noBatches, { idleMs: 1000 })))

    await vi.advanceTimersByTimeAsync(900)
    expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))
    await vi.advanceTimersByTimeAsync(200)

    expectFreePlaces(limit, 1)
  })

  it('keeps no place for a stream that was closed already', async () => {
    const limit = new StreamLimit(1)
    const stream = rows().destroy()
    await once(stream, 'close')

    expect(limit.open(() => stream)).toBe(stream)
    expectFreePlaces(limit, 1)
  })

  it('gives the place back once for a stream that is destroyed but not closed yet', async () => {
    const limit = new StreamLimit(2)
    limit.open(rows)
    const stream = limit.open(() => rows().destroy())
    expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))
    await once(stream, 'close')

    expectFreePlaces(limit, 1)
  })

  it('keeps no place when the stream could not be opened', () => {
    const limit = new StreamLimit(1)
    const open = (): Readable => {
      throw failure
    }

    expect(() => limit.open(open)).toThrow(failure)
    expectFreePlaces(limit, 1)
  })
})

describe('StreamLimit.openAsync()', () => {
  it('gives one of two calls at once the last place, and rejects the other one without opening it', async () => {
    const limit = new StreamLimit(2)
    limit.open(rows)
    let opened = 0
    const open = (): Promise<Readable> => {
      opened += 1
      return Promise.resolve(rows())
    }

    const [first, second] = await Promise.allSettled([limit.openAsync(open), limit.openAsync(open)])

    expect(first).toMatchObject({ status: 'fulfilled' })
    expect(second).toMatchObject({ status: 'rejected', reason: FULL })
    expect(opened).toBe(1)
  })

  it('holds the place until the stream is closed', async () => {
    const limit = new StreamLimit(1)
    const stream = await limit.openAsync(() => Promise.resolve(rows()))
    expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))

    stream.resume()
    await once(stream, 'close')
    expectFreePlaces(limit, 1)
  })

  it('keeps no place for a stream that was closed already', async () => {
    const limit = new StreamLimit(1)
    const stream = rows().destroy()
    await once(stream, 'close')

    expect(await limit.openAsync(() => Promise.resolve(stream))).toBe(stream)
    expectFreePlaces(limit, 1)
  })

  it.each<[string, () => Promise<Readable>]>([
    ['rejects', () => Promise.reject(failure)],
    [
      'throws before it returns a promise',
      () => {
        throw failure
      },
    ],
  ])('rejects and gives the place back once when the function %s', async (_name, open) => {
    const limit = new StreamLimit(2)
    limit.open(rows)

    expect(await rejectionOf(limit.openAsync(open))).toBe(failure)
    expectFreePlaces(limit, 1)
  })
})

describe('StreamLimit.run()', () => {
  it('shares the places with open() and holds one until the work has ended', async () => {
    const limit = new StreamLimit(1)
    const { opened: finished, open: finish } = gate()
    const running = limit.run(() => finished.then(() => 'saved'))

    expect(() => limit.open(rows)).toThrow(expect.objectContaining(FULL))
    expect(await rejectionOf(limit.run(() => Promise.resolve()))).toMatchObject(FULL)
    finish()
    expect(await running).toBe('saved')
    expectFreePlaces(limit, 1)
  })

  it.each<[string, () => Promise<void>]>([
    ['rejects', () => Promise.reject(failure)],
    [
      'throws before it returns a promise',
      () => {
        throw failure
      },
    ],
  ])('gives the place back once when the work %s', async (_name, work) => {
    const limit = new StreamLimit(2)
    limit.open(rows)

    expect(await rejectionOf(limit.run(work))).toBe(failure)
    expectFreePlaces(limit, 1)
  })
})
