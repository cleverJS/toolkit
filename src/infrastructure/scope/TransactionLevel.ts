import { PassThrough, Readable } from 'stream'

import { pumpRows } from '../../utils/helpers/streams'

import { TransactionRolledBackError } from './TransactionRolledBackError'

interface ILevelStream {
  readonly consumer: Readable
  readonly destination: PassThrough
  readonly pumped: Promise<void>
}

export abstract class TransactionLevel {
  #failed = false
  #firstError: unknown
  readonly #streams = new Set<ILevelStream>()

  public get hasFailed(): boolean {
    return this.#failed
  }

  public static pumpRows(
    level: TransactionLevel | undefined,
    rows: () => AsyncIterable<unknown>,
    destination: PassThrough,
    consumer: Readable,
    readToEnd = false
  ): void {
    const pumped = level ? level.#track(rows, destination, consumer) : pumpRows(rows, destination, readToEnd)
    void pumped.catch((error: unknown) => destination.destroy(error as Error))
  }

  public refuseCallIfFailed(): void {
    if (this.#failed) {
      throw TransactionRolledBackError.callRefused(this.#firstError)
    }
  }

  public refuseCommitIfFailed(): void {
    if (this.#failed) {
      throw TransactionRolledBackError.commitRefused(this.#firstError)
    }
  }

  public async admitCall(): Promise<void> {
    await this.#drainsEnded()
    this.refuseCallIfFailed()
  }

  public async run<T>(callback: () => Promise<T>): Promise<T> {
    let value: T
    try {
      value = await callback()
    } finally {
      for (const { destination } of this.#streams) {
        destination.destroy()
      }
      await this.#drainsEnded()
    }
    this.refuseCommitIfFailed()
    return value
  }

  public fail(error: unknown): void {
    if (this.#failed) {
      return
    }
    this.#failed = true
    this.#firstError = TransactionLevel.#singleErrorOf(error)
  }

  public async failIfServerEndedTransaction(isOpen: () => PromiseLike<boolean>, error: unknown): Promise<void> {
    if (this.#failed) {
      return
    }
    if (!(await TransactionLevel.#answersYes(isOpen))) {
      this.fail(error)
    }
  }

  static async #answersYes(question: () => PromiseLike<boolean>): Promise<boolean> {
    try {
      return await question()
    } catch {
      return false
    }
  }

  static #singleErrorOf(error: unknown): unknown {
    if (error instanceof TransactionRolledBackError) {
      return error.cause
    }
    if (Array.isArray(error) && error.length > 0) {
      return error[0] as unknown
    }
    return error
  }

  #track(rows: () => AsyncIterable<unknown>, destination: PassThrough, consumer: Readable): Promise<void> {
    const stream: ILevelStream = { consumer, destination, pumped: this.#pumpAfterDrains(rows, destination) }
    this.#streams.add(stream)
    const forget = (): void => {
      this.#streams.delete(stream)
    }
    void stream.pumped.then(forget, forget)
    return stream.pumped
  }

  async #pumpAfterDrains(rows: () => AsyncIterable<unknown>, destination: PassThrough): Promise<void> {
    await this.admitCall()
    try {
      await pumpRows(rows, destination, true)
    } catch (error) {
      this.fail(error)
      throw error
    }
  }

  async #drainsEnded(): Promise<void> {
    const drains = [...this.#streams].filter(({ consumer, destination }) => consumer.destroyed || destination.destroyed)
    await Promise.allSettled(drains.map(({ pumped }) => pumped))
  }
}
