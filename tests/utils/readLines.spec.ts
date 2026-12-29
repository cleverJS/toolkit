import { once } from 'events'
import { createServer } from 'http'
import { AddressInfo, connect } from 'net'
import { Readable } from 'stream'
import { setImmediate as nextTurn } from 'timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { IReadLinesOptions, readLines } from '../../src/streams'
import { collectGarbage, drain, firstRowOf, rejectionOf, settledWithin, sleep, watchTimers } from '../infrastructure/support/calls'

const ANSWER_MS = 1000
const IDLE_MS = 50
const ROOMY: IReadLinesOptions = { lineBytes: 1000, totalBytes: 1000 }
const failure = new Error('disk failed')

function bytes(...chunks: (string | Buffer)[]): Readable {
  return Readable.from(
    chunks.map((chunk) => Buffer.from(chunk as string)),
    { objectMode: false }
  )
}

function openSource(...chunks: string[]): Readable {
  const source = new Readable({ read: () => undefined })
  chunks.forEach((chunk) => source.push(chunk))
  return source
}

function neverGiving(): Readable {
  async function* rows(): AsyncGenerator<string> {
    await new Promise(() => undefined)
    yield 'never'
  }
  return Readable.from(rows())
}

function linesOf(source: Readable, options: Partial<IReadLinesOptions> = {}): Promise<unknown[]> {
  return settledWithin(ANSWER_MS, drain(readLines(source, { ...ROOMY, ...options })))
}

function refusalOf(source: Readable, options: Partial<IReadLinesOptions> = {}): Promise<Error> {
  return rejectionOf(linesOf(source, options))
}

describe('readLines(): where a line ends', () => {
  it.each<[string, string[], string[]]>([
    ['in several chunks', ['on', 'e\ntw', 'o', '\nthree\n'], ['one', 'two', 'three']],
    ['without a line feed after the last one', ['one\ntwo'], ['one', 'two']],
    ['with empty lines between and at the end', ['\none\n\n\n'], ['', 'one', '', '']],
    ['with \\r\\n', ['one\r\n\r\ntwo\r\n'], ['one', '', 'two']],
    ['with \\r\\n that is split between two chunks', ['one\r', '\ntwo'], ['one', 'two']],
    ['with a \\r that ends no line', ['o\rne\ntwo\r'], ['o\rne', 'two\r']],
    ['from an empty source', [], []],
  ])('gives the lines %s', async (_name, chunks, expected) => {
    expect(await linesOf(bytes(...chunks))).toEqual(expected)
  })

  it('keeps a character whole that is split between two chunks', async () => {
    const text = Buffer.from('č😀\n')

    for (let cut = 1; cut < text.length; cut++) {
      expect(await linesOf(bytes(text.subarray(0, cut), text.subarray(cut)))).toEqual(['č😀'])
    }
  })
})

describe('readLines(): a source of text', () => {
  it('reads strings, also when a character is split between two of them', async () => {
    const [firstHalf, secondHalf] = '😀'.split('')

    expect(await linesOf(Readable.from(['a\nč', 'č\n', firstHalf, `${secondHalf}\n`]))).toEqual(['a', 'čč', '😀'])
  })

  it('reads a stream with setEncoding()', async () => {
    const text = Buffer.from('č\n😀')
    const source = bytes(text.subarray(0, 1), text.subarray(1, 5), text.subarray(5)).setEncoding('utf8')

    expect(await linesOf(source)).toEqual(['č', '😀'])
  })

  it('counts bytes, not characters', async () => {
    expect(await linesOf(Readable.from(['čč\n']), { lineBytes: 4, totalBytes: 5 })).toEqual(['čč'])
    expect(await refusalOf(Readable.from(['čč\n']), { lineBytes: 3 })).toMatchObject({ code: 'ERR_LINE_TOO_LONG' })
    expect(await refusalOf(Readable.from(['čč\n']), { totalBytes: 4 })).toMatchObject({ code: 'ERR_SOURCE_TOO_LARGE' })
  })

  it('reads the chunks of a web stream', async () => {
    expect(await linesOf(Readable.from([new Uint8Array([0x61, 0x0a, 0x62])]))).toEqual(['a', 'b'])
  })
})

describe('readLines(): the limits', () => {
  it.each<[string, string[]]>([
    ['in one chunk', ['abcd\nabcde\n']],
    ['in several chunks', ['abcd\nab', 'cde\n']],
    ['without a line feed', ['abcd\nab', 'cd', 'e']],
  ])('takes a line of lineBytes and names a longer one %s, without its content', async (_name, chunks) => {
    const lines = readLines(bytes(...chunks), { ...ROOMY, lineBytes: 4 })

    expect((await lines.next()).value).toBe('abcd')
    expect(await rejectionOf(lines.next())).toMatchObject({ code: 'ERR_LINE_TOO_LONG', message: 'Line 2 is longer than 4 bytes' })
  })

  it('refuses a line that is too long without waiting for its end', async () => {
    expect(await refusalOf(openSource('abcde'), { lineBytes: 4 })).toMatchObject({ code: 'ERR_LINE_TOO_LONG' })
  })

  it('takes a source of totalBytes and refuses a larger one', async () => {
    expect(await linesOf(bytes('abc\n', 'de'), { totalBytes: 6 })).toEqual(['abc', 'de'])
    expect(await refusalOf(bytes('abc\n', 'def'), { totalBytes: 6 })).toMatchObject({
      code: 'ERR_SOURCE_TOO_LARGE',
      message: 'The source is larger than 6 bytes',
    })
  })

  it('collects no more than the line, however small its chunks are', async () => {
    const lineBytes = 300_000
    const lines = readLines(Readable.from(oneByteChunks(lineBytes)), { lineBytes, totalBytes: lineBytes })
    await collectGarbage()
    const before = usedMemory()
    const reading = lines.next()
    await lineIsCollected
    await collectGarbage()

    expect(usedMemory() - before).toBeLessThan(10_000_000)
    endOfLine.release()
    expect((await reading).value).toHaveLength(lineBytes)
  })

  it.each(['lineBytes', 'totalBytes'])('refuses a %s that is no positive integer, at the call', (name) => {
    for (const value of [0, -1, 1.5, NaN, Infinity, '5' as unknown as number]) {
      expect(() => readLines(bytes(), { ...ROOMY, [name]: value })).toThrow(`${name} must be a positive integer, got ${value}`)
    }
  })

  it('refuses a wrong idleMs at the call', () => {
    expect(() => readLines(bytes(), { ...ROOMY, idleMs: 0 })).toThrow('idleMs must be an integer from 1 to 2147483647, got 0')
  })
})

const endOfLine = { release: (): void => undefined }
let collected = (): void => undefined
const lineIsCollected = new Promise<void>((resolve) => (collected = resolve))

async function* oneByteChunks(count: number): AsyncGenerator<Buffer> {
  for (let index = 0; index < count; index++) {
    yield Buffer.alloc(1, 'a')
  }
  const released = new Promise<void>((resolve) => (endOfLine.release = resolve))
  collected()
  await released
}

function usedMemory(): number {
  const { heapUsed, external } = process.memoryUsage()
  return heapUsed + external
}

describe('readLines(): a source that fails or stops', () => {
  it('fails with the error of the source, after the lines before it', async () => {
    const source = openSource('one\ntw')
    const lines = readLines(source, ROOMY)

    expect((await lines.next()).value).toBe('one')
    source.destroy(failure)
    expect(await settledWithin(ANSWER_MS, rejectionOf(lines.next()))).toBe(failure)
  })

  it('fails when the source was closed before its end', async () => {
    const source = openSource('one\ntw')
    source.destroy()

    expect(await refusalOf(source)).toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' })
  })

  it.each<[string, () => Readable]>([
    ['an open stream', () => openSource('one')],
    ['a generator that waits for ever', neverGiving],
  ])('fails when the source gives nothing for idleMs, and destroys it: %s', async (_name, open) => {
    for (const drainOnStop of [false, true]) {
      const source = open()

      expect(await refusalOf(source, { idleMs: IDLE_MS, drainOnStop })).toMatchObject({
        code: 'ERR_STREAM_IDLE',
        message: `The source gave nothing for ${IDLE_MS} ms`,
      })
      expect(source.destroyed).toBe(true)
    }
  })

  it('does not count the time in which nobody asks for a line', async () => {
    const source = openSource('one\n')
    const lines = readLines(source, { ...ROOMY, idleMs: IDLE_MS })
    await lines.next()
    const second = lines.next()
    source.push('two\n')
    await second
    await sleep(IDLE_MS * 3)
    source.push('three\n')
    source.push(null)

    expect(await settledWithin(ANSWER_MS, drain(lines))).toEqual(['three'])
  })
})

describe('readLines(): an early stop', () => {
  it('destroys the source by default', async () => {
    const left = openSource('one\ntwo\n')
    expect(await firstRowOf(readLines(left, ROOMY))).toBe('one')
    expect(left.destroyed).toBe(true)

    const refused = openSource('too long')
    await refusalOf(refused, { lineBytes: 3 })
    expect(refused.destroyed).toBe(true)
  })
})

describe('readLines(): a stop while it waits for the source', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['closes the source', false],
    ['with drainOnStop drops the rest', true],
  ])('reads on until the line ends, also for longer than idleMs, then %s', async (_name, drainOnStop) => {
    vi.useFakeTimers()
    const source = openSource()
    const lines = readLines(source, { ...ROOMY, idleMs: IDLE_MS, drainOnStop })
    void lines.next()
    const stopped = lines.return(undefined)
    for (let chunk = 0; chunk < 5; chunk++) {
      source.push('a')
      await vi.advanceTimersByTimeAsync(IDLE_MS - 10)
    }
    expect(source.destroyed).toBe(false)

    source.push('\n')
    await stopped
    source.push('a'.repeat(ROOMY.totalBytes * 2))
    await vi.advanceTimersByTimeAsync(IDLE_MS * 3)

    expect(source.destroyed).toBe(!drainOnStop)
    expect(source.readableFlowing).toBe(drainOnStop)
  })
})

describe('readLines(): an early stop with drainOnStop', () => {
  it.each<[string, (source: Readable) => Promise<unknown>]>([
    ['the reader leaves', (source) => firstRowOf(readLines(source, { ...ROOMY, drainOnStop: true }))],
    ['a limit is passed', (source) => refusalOf(source, { lineBytes: 2, drainOnStop: true })],
  ])('reads the source to its end when %s', async (_name, stop) => {
    const source = openSource('one\ntwo\n')
    await stop(source)
    expect(source.destroyed).toBe(false)

    const ended = once(source, 'end')
    source.push('the rest')
    source.push(null)
    await settledWithin(ANSWER_MS, ended)
  })

  it.each<[string, string, (source: Readable) => Promise<unknown>]>([
    ['the reader left', 'one\n', (source) => firstRowOf(readLines(source, { ...ROOMY, totalBytes: 10, drainOnStop: true }))],
    ['the source was too large', 'one\ntwo\nthree\n', (source) => refusalOf(source, { totalBytes: 10, drainOnStop: true })],
  ])('drops more than totalBytes after %s', async (_name, start, stop) => {
    const source = openSource(start)
    await stop(source)
    const ended = once(source, 'end')
    source.push('a'.repeat(100))
    await nextTurn()
    source.push('a'.repeat(100))
    source.push(null)

    await settledWithin(ANSWER_MS, ended)
  })

  it('waits for the rest longer than idleMs, without a timer', async () => {
    const timers = watchTimers(IDLE_MS)
    const source = openSource('one\n')
    await firstRowOf(readLines(source, { ...ROOMY, idleMs: IDLE_MS, drainOnStop: true }))
    await sleep(IDLE_MS * 3)
    const { made, cleared } = timers()
    vi.restoreAllMocks()
    expect(source.destroyed).toBe(false)
    expect(made).toBe(1)
    expect(cleared).toBe(1)

    const ended = once(source, 'end')
    source.push(null)
    await settledWithin(ANSWER_MS, ended)
  })

  it.each([
    ['fails', failure],
    ['is closed before its end', undefined],
  ])('survives a source that %s while the rest is dropped', async (_name, error) => {
    const source = openSource('one\ntwo\n')
    await firstRowOf(readLines(source, { ...ROOMY, drainOnStop: true }))
    source.push('more\n')
    await nextTurn()
    const closed = new Promise((resolve) => source.once('close', resolve))
    source.destroy(error)

    await settledWithin(ANSWER_MS, closed)
    expect(source.errored).toBe(error ?? null)
  })
})

describe('readLines(): its timer', () => {
  it('does not keep the process alive', async () => {
    const made = vi.spyOn(globalThis, 'setTimeout')
    const source = openSource()
    const lines = readLines(source, ROOMY)

    const first = lines.next()
    const timer = made.mock.results[0].value as NodeJS.Timeout
    const keepsAlive = timer.hasRef()
    vi.restoreAllMocks()
    source.push('one\n')
    await first
    await lines.return(undefined)

    expect(keepsAlive).toBe(false)
  })
})

describe('readLines() of an HTTP request', () => {
  it('with drainOnStop lets a client that reads only after sending all, and more than totalBytes, get the answer', async () => {
    const body = Buffer.alloc(20_000_000, 'some line\n')
    const server = createServer((request, response) => {
      const lines = readLines(request, { lineBytes: 10, totalBytes: 5_000_000, drainOnStop: true })
      drain(lines).catch((error: Error) => response.end(error.message))
    })
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1').pause()
    try {
      client.write(`POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`)
      await settledWithin(ANSWER_MS * 3, new Promise((resolve) => client.write(body, resolve)))
      const [answer] = (await settledWithin(ANSWER_MS, once(client.resume(), 'data'))) as [Buffer]

      expect(answer.toString()).toContain('The source is larger than 5000000 bytes')
    } finally {
      client.destroy()
      server.close()
    }
  })
})
