import { PassThrough, Readable, Writable } from 'stream'

export const DEFAULT_IDLE_MS = 300_000
const MAX_IDLE_MS = 2_147_483_647

export function assertIdleMs(idleMs: number): void {
  if (!(Number.isInteger(idleMs) && idleMs >= 1 && idleMs <= MAX_IDLE_MS)) {
    throw new Error(`idleMs must be an integer from 1 to ${MAX_IDLE_MS}, got ${idleMs}`)
  }
}

export function assertPositiveInteger(name: string, value: number): void {
  if (!(Number.isSafeInteger(value) && value >= 1)) {
    throw new Error(`${name} must be a positive integer, got ${value}`)
  }
}

export function idleError(message: string): Error {
  return Object.assign(new Error(message), { code: 'ERR_STREAM_IDLE' })
}

export function drainedOrClosed(stream: Writable): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      stream.off('drain', done)
      stream.off('close', done)
      resolve()
    }
    stream.on('drain', done)
    stream.on('close', done)
  })
}

export async function destroyingOnFailure<T>(stream: Readable, work: () => Promise<T>): Promise<T> {
  stream.on('error', (error) => stream.destroy(error))
  try {
    return await work()
  } catch (error) {
    stream.destroy()
    throw error
  }
}

/**
 * Peeks at the first chunk of a readable stream and returns it along with a replay stream
 * that contains all data (including the first chunk).
 *
 * @template T - The type of the first chunk
 * @param originalStream - The source readable stream (must support async iteration)
 * @returns An object containing the first chunk and a PassThrough stream with all data
 * @throws Error if the stream doesn't support async iteration or is empty
 *
 * @example
 * ```typescript
 * const { first, replayStream } = await peekAndReplayStream<Buffer>(sourceStream)
 * console.log('First chunk:', first)
 * replayStream.pipe(destination)
 * ```
 */
export function peekAndReplayStream<T>(originalStream: Readable): Promise<{ first: T; replayStream: PassThrough }> {
  return peekAndReplayWithin<T>(originalStream)
}

export async function unlessEmpty<T>(peeking: Promise<T>): Promise<T | undefined> {
  try {
    return await peeking
  } catch (error) {
    if (error instanceof Error && error.message === 'Stream is empty') {
      return undefined
    }
    throw error
  }
}

export async function peekAndReplayWithin<T, Row = T>(
  originalStream: Readable,
  limit?: { idleMs: number; message: string },
  toChunk: (row: Row) => T = (row) => row as unknown as T
): Promise<{ first: T; replayStream: PassThrough }> {
  const outputStream = new PassThrough({ objectMode: true })
  let isHeldBack = false

  // Permanent guard listener: if the original stream errors before the caller
  // attaches a consumer (pipe/pipeline/for-await), the destroy(err) below would
  // otherwise be an unhandled 'error' event and crash the process. A consumer
  // attached later still receives the error — Node keeps the destroy error and
  // rejects async iteration / pipeline with it.
  const suppressUnhandledError = () => {
    // Intentionally empty — the error is delivered to the consumer via the
    // destroyed stream state, not via this listener.
  }
  outputStream.on('error', suppressUnhandledError)

  const cleanup = (err?: Error) => {
    if (!originalStream.destroyed) {
      originalStream.destroy(err)
    }
    if (!outputStream.destroyed) {
      outputStream.destroy(err)
    }
  }
  const idle = limit && setTimeout(() => (isHeldBack ? idle?.refresh() : cleanup(idleError(limit.message))), limit.idleMs).unref()

  // Forward errors from original stream to output stream
  originalStream.on('error', (err) => {
    cleanup(err)
  })

  // Clean up originalStream when outputStream is destroyed
  outputStream.on('close', () => {
    clearTimeout(idle)
    if (!originalStream.destroyed) {
      originalStream.destroy()
    }
  })

  let asyncIter: AsyncIterator<Row>
  try {
    asyncIter = (originalStream[Symbol.asyncIterator] as () => AsyncIterator<Row>)()
  } catch (err) {
    cleanup(err as Error)
    throw new Error('Stream does not support async iteration')
  }

  try {
    const failed = new Promise<never>((_resolve, reject) => outputStream.once('error', reject))
    const result = await Promise.race([asyncIter.next(), failed])
    idle?.refresh()

    if (result.done) {
      outputStream.end()
      throw new Error('Stream is empty')
    }

    const firstChunk = toChunk(result.value)
    if (!outputStream.write(firstChunk) && !outputStream.destroyed) {
      await drainedOrClosed(outputStream)
    }

    async function pumpRest() {
      const iterable = {
        [Symbol.asyncIterator]() {
          return asyncIter
        },
      }

      for await (const row of iterable) {
        if (outputStream.destroyed) {
          return
        }
        if (!outputStream.write(toChunk(row)) && !outputStream.destroyed) {
          isHeldBack = true
          await drainedOrClosed(outputStream)
          isHeldBack = false
        }
        idle?.refresh()
      }
      clearTimeout(idle)
      if (!outputStream.destroyed) {
        outputStream.end()
      }
    }

    pumpRest().catch((err: Error) => {
      if (!outputStream.destroyed) {
        outputStream.destroy(err)
      }
    })

    return { first: firstChunk, replayStream: outputStream }
  } catch (err) {
    cleanup(err as Error)
    throw err
  }
}

function takesNoMoreRows(stream: Writable): Error {
  if (stream.errored) {
    return stream.errored
  }
  return stream.writableEnded
    ? Object.assign(new Error('The stream was ended, no more rows can be written'), { code: 'ERR_STREAM_WRITE_AFTER_END' })
    : Object.assign(new Error('The stream was closed, no more rows can be written'), { code: 'ERR_STREAM_PREMATURE_CLOSE' })
}

function drainedOrFailed(stream: Writable, idleMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const idle = setTimeout(() => onError(idleError(`The stream took no row for ${idleMs} ms`)), idleMs).unref()
    const stopListening = (): void => {
      clearTimeout(idle)
      stream.off('drain', onDrain)
      stream.off('error', onError)
      stream.off('finish', onEnd)
      stream.off('close', onEnd)
    }
    const onDrain = (): void => {
      stopListening()
      resolve()
    }
    const onError = (error: Error): void => {
      stopListening()
      reject(error)
    }
    const onEnd = (): void => onError(takesNoMoreRows(stream))
    stream.on('drain', onDrain)
    stream.on('error', onError)
    stream.on('finish', onEnd)
    stream.on('close', onEnd)
  })
}

export async function writeRow(stream: Writable, row: unknown, { idleMs = DEFAULT_IDLE_MS }: { idleMs?: number } = {}): Promise<void> {
  assertIdleMs(idleMs)
  if (stream.errored || stream.writableEnded || stream.destroyed) {
    throw takesNoMoreRows(stream)
  }
  const hasRoom: boolean | undefined = stream.write(row)
  if (hasRoom === false) {
    await drainedOrFailed(stream, idleMs)
  }
}
