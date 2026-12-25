import { PassThrough, Readable, Writable } from 'stream'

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

export async function pumpRows(rows: () => AsyncIterable<unknown>, destination: PassThrough, readToEnd = false): Promise<void> {
  for await (const row of rows()) {
    if (destination.destroyed) {
      if (readToEnd) {
        continue
      }
      return
    }
    if (!destination.write(row) && !destination.destroyed) {
      await drainedOrClosed(destination)
    }
  }
  if (!destination.destroyed) {
    destination.end()
  }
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
export async function peekAndReplayStream<T>(originalStream: Readable): Promise<{ first: T; replayStream: PassThrough }> {
  const outputStream = new PassThrough({ objectMode: true })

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

  // Forward errors from original stream to output stream
  originalStream.on('error', (err) => {
    cleanup(err)
  })

  // Clean up originalStream when outputStream is destroyed
  outputStream.on('close', () => {
    if (!originalStream.destroyed) {
      originalStream.destroy()
    }
  })

  let asyncIter: AsyncIterator<T>
  try {
    asyncIter = (originalStream[Symbol.asyncIterator] as () => AsyncIterator<T>)()
  } catch (err) {
    cleanup(err as Error)
    throw new Error('Stream does not support async iteration')
  }

  try {
    const result = await asyncIter.next()
    const firstChunk = result.value as T
    const done = result.done

    if (done) {
      outputStream.end()
      throw new Error('Stream is empty')
    }

    if (!outputStream.write(firstChunk) && !outputStream.destroyed) {
      await drainedOrClosed(outputStream)
    }

    async function pumpRest() {
      const iterable = {
        [Symbol.asyncIterator]() {
          return asyncIter
        },
      }

      for await (const chunk of iterable) {
        if (outputStream.destroyed) {
          return
        }
        if (!outputStream.write(chunk) && !outputStream.destroyed) {
          await drainedOrClosed(outputStream)
        }
      }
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
