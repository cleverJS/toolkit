import type { Readable } from 'stream'

import { assertPositiveInteger } from './streams'

export interface IStreamLimitOptions {
  error?: () => Error
}

export class StreamLimit {
  readonly #max: number
  readonly #error: () => Error
  #taken = 0

  public constructor(max: number, { error }: IStreamLimitOptions = {}) {
    assertPositiveInteger('max', max)
    this.#max = max
    this.#error = error ?? (() => tooManyStreams(max))
  }

  public open<T extends Readable>(openStream: () => T): T {
    this.#take()
    try {
      return this.#giveBackOnClose(openStream())
    } catch (error) {
      this.#giveBack()
      throw error
    }
  }

  public async openAsync<T extends Readable>(openStream: () => Promise<T>): Promise<T> {
    this.#take()
    try {
      return this.#giveBackOnClose(await openStream())
    } catch (error) {
      this.#giveBack()
      throw error
    }
  }

  public async run<T>(work: () => Promise<T>): Promise<T> {
    this.#take()
    try {
      return await work()
    } finally {
      this.#giveBack()
    }
  }

  #take(): void {
    if (this.#taken >= this.#max) {
      throw this.#error()
    }
    this.#taken += 1
  }

  #giveBackOnClose<T extends Readable>(stream: T): T {
    if (stream.closed) {
      this.#giveBack()
    } else {
      stream.once('close', () => this.#giveBack())
    }
    return stream
  }

  #giveBack(): void {
    this.#taken -= 1
  }
}

function tooManyStreams(max: number): Error {
  return Object.assign(new Error(`No more than ${max} streams may be open at a time`), { code: 'ERR_TOO_MANY_STREAMS' })
}
