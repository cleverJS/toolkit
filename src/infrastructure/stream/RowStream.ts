import { Readable } from 'node:stream'

import { assertIdleMs, DEFAULT_IDLE_MS, idleError } from '../../utils/helpers/streams'

import { gate } from './gate'

export type TBatches = AsyncGenerator<unknown[], void>
export type TReadBatches = (reading: IReading) => TBatches
export type TMapRow = (row: unknown) => unknown

export interface IReading {
  readonly stopped: AbortSignal
  readonly mayStart: () => boolean
}

export interface IRowStreamOptions {
  idleMs?: number
}

const ROWS_AHEAD = 500
const MAX_CLOSE_MS = 2000

export class RowStream extends Readable {
  readonly #batches: TBatches
  readonly #mapRow: TMapRow
  readonly #stopped = new AbortController()
  readonly #released = gate()
  readonly #idle: NodeJS.Timeout
  #opened?: Promise<void>
  #batch: unknown[] = []
  #next = 0
  #isExhausted = false

  public constructor(read: TReadBatches, { idleMs = DEFAULT_IDLE_MS }: IRowStreamOptions = {}, mapRow: TMapRow = (row) => row) {
    assertIdleMs(idleMs)
    super({ objectMode: true, highWaterMark: ROWS_AHEAD })
    const { signal: stopped } = this.#stopped
    this.#batches = read({ stopped, mayStart: () => !stopped.aborted })
    this.#mapRow = mapRow
    this.#idle = setTimeout(() => this.#endIfNobodyReads(idleMs), idleMs).unref()
    this.on('error', () => undefined)
    super.read(0)
  }

  public get isOpen(): boolean {
    return !this.destroyed && !this.readableEnded
  }

  public get released(): Promise<void> {
    return this.#released.opened
  }

  public async opened(): Promise<this> {
    await this.#opened
    return this
  }

  public override read(size?: number): unknown {
    const row: unknown = super.read(size)
    if (row !== null) {
      this.#moved()
    }
    return row
  }

  public override _read(): void {
    if (this.#isExhausted || this.#next < this.#batch.length) {
      this.#pushNext()
      return
    }
    const fetched = this.#fetch().then(() => this.#pushNext())
    this.#opened ??= fetched
    fetched.catch((error: Error) => this.destroy(error))
  }

  public override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    clearTimeout(this.#idle)
    this.#stopped.abort()
    this.#batches.return().then(this.#released.open, this.#released.open)
    const limit = setTimeout(() => callback(error), MAX_CLOSE_MS).unref()
    void this.released.then(() => {
      clearTimeout(limit)
      callback(error)
    })
  }

  async #fetch(): Promise<void> {
    const { done, value } = await this.#batches.next()
    this.#isExhausted = done === true
    this.#batch = value ?? []
    this.#next = 0
    this.#moved()
  }

  #pushNext(): void {
    if (this.destroyed) {
      return
    }
    while (this.#next < this.#batch.length) {
      const row = this.#mapRow(this.#batch[this.#next++])
      if (row !== null && row !== undefined) {
        this.push(row)
        return
      }
    }
    if (this.#isExhausted) {
      this.push(null)
    } else {
      this._read()
    }
  }

  #moved(): void {
    if (!this.destroyed) {
      this.#idle.refresh()
    }
  }

  #endIfNobodyReads(idleMs: number): void {
    if (this.readableLength > 0) {
      this.destroy(idleError(`No row was taken for ${idleMs} ms, so the read was stopped`))
    } else if (this.#isExhausted) {
      super.read(0)
    } else {
      this.#idle.refresh()
    }
  }
}

export function libraryRows(open: () => AsyncIterable<unknown>, isInTransaction: boolean): TReadBatches {
  return async function* () {
    const rows = open()[Symbol.asyncIterator]()
    let isWhole = false
    try {
      for (let row = await rows.next(); !row.done; row = await rows.next()) {
        yield [row.value]
      }
      isWhole = true
    } finally {
      while (isInTransaction && !isWhole) {
        isWhole = (await rows.next()).done === true
      }
      await rows.return?.()
    }
  }
}

export function unsupportedByStream(dialect: string): Error {
  return new Error(`scope.stream() supports only PostgreSQL and SQL Server, this connection is "${dialect}"`)
}
