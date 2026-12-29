import type { Readable } from 'stream'

import { assertIdleMs, assertPositiveInteger, DEFAULT_IDLE_MS, idleError } from './streams'

export interface IReadLinesOptions {
  lineBytes: number
  totalBytes: number
  drainOnStop?: boolean
  idleMs?: number
}

const LINE_FEED = 0x0a

export function readLines(source: Readable, options: IReadLinesOptions): AsyncGenerator<string> {
  const { lineBytes, totalBytes, drainOnStop = false, idleMs = DEFAULT_IDLE_MS } = options
  assertPositiveInteger('lineBytes', lineBytes)
  assertPositiveInteger('totalBytes', totalBytes)
  assertIdleMs(idleMs)
  return linesOf(chunksOf(source, drainOnStop, idleMs), new LineBuffer(lineBytes), totalBytes)
}

class LineBuffer {
  readonly #maxBytes: number
  #bytes = Buffer.alloc(0)
  #length = 0
  #number = 1

  public constructor(maxBytes: number) {
    this.#maxBytes = maxBytes
  }

  public get isEmpty(): boolean {
    return this.#length === 0
  }

  public add(part: Buffer): void {
    const length = this.#length + part.length
    if (length > this.#maxBytes) {
      throw Object.assign(new Error(`Line ${this.#number} is longer than ${this.#maxBytes} bytes`), { code: 'ERR_LINE_TOO_LONG' })
    }
    if (length > this.#bytes.length) {
      const larger = Buffer.allocUnsafe(Math.min(Math.max(length, this.#bytes.length * 2), this.#maxBytes))
      this.#bytes.copy(larger, 0, 0, this.#length)
      this.#bytes = larger
    }
    part.copy(this.#bytes, this.#length)
    this.#length = length
  }

  public take(): string {
    const text = this.#bytes.toString('utf8', 0, this.#length)
    this.#length = 0
    this.#number += 1
    return text
  }
}

async function* linesOf(chunks: AsyncIterable<Buffer>, line: LineBuffer, totalBytes: number): AsyncGenerator<string> {
  let received = 0
  for await (const chunk of chunks) {
    received += chunk.length
    if (received > totalBytes) {
      throw Object.assign(new Error(`The source is larger than ${totalBytes} bytes`), { code: 'ERR_SOURCE_TOO_LARGE' })
    }
    let start = 0
    for (let end = chunk.indexOf(LINE_FEED); end !== -1; end = chunk.indexOf(LINE_FEED, start)) {
      line.add(chunk.subarray(start, end))
      const text = line.take()
      yield text.endsWith('\r') ? text.slice(0, -1) : text
      start = end + 1
    }
    line.add(chunk.subarray(start))
  }
  if (!line.isEmpty) {
    yield line.take()
  }
}

async function* chunksOf(source: Readable, drainOnStop: boolean, idleMs: number): AsyncGenerator<Buffer> {
  const chunks = source.iterator({ destroyOnReturn: !drainOnStop }) as AsyncIterableIterator<string | Uint8Array>
  const toBytes = bytesOfChunks()
  try {
    for (let next = await nextWithin(idleMs, chunks, source); next.done !== true; next = await nextWithin(idleMs, chunks, source)) {
      yield toBytes(next.value)
    }
  } finally {
    if (!source.destroyed) {
      await chunks.return?.()
      if (drainOnStop) {
        source.on('error', () => undefined).resume()
      }
    }
  }
}

async function nextWithin<T>(idleMs: number, chunks: AsyncIterator<T>, source: Readable): Promise<IteratorResult<T>> {
  let idle: NodeJS.Timeout | undefined
  const silence = new Promise<never>((_resolve, reject) => {
    const stop = (): void => {
      const error = idleError(`The source gave nothing for ${idleMs} ms`)
      reject(error)
      source.destroy(error)
    }
    idle = setTimeout(stop, idleMs).unref()
  })
  try {
    return await Promise.race([chunks.next(), silence])
  } finally {
    clearTimeout(idle)
  }
}

function bytesOfChunks(): (chunk: string | Uint8Array) => Buffer {
  let firstHalf = ''
  return (chunk) => {
    if (typeof chunk !== 'string') {
      return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    }
    const text = firstHalf + chunk
    firstHalf = /[\uD800-\uDBFF]$/.test(text) ? text.slice(-1) : ''
    return Buffer.from(text.slice(0, text.length - firstHalf.length))
  }
}
