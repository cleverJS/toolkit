import { IReading, IRowStreamOptions, RowStream, TBatches, TMapRow, TReadBatches } from '../stream/RowStream'

import { callAfterEnd, callBesideBulkInsert, callBesideStream, streamBesideNested } from './refusals'
import { TransactionRolledBackError } from './TransactionRolledBackError'

export abstract class TransactionLevel {
  readonly #streams = new Set<RowStream>()
  #failed = false
  #firstError: unknown
  #openNested = 0
  #isBulkInserting = false
  #isStreamSent = false

  public get hasFailed(): boolean {
    return this.#failed
  }

  public get isReadingStream(): boolean {
    return this.#isStreamSent && this.#hasOpenStream()
  }

  public static openStream(level: TransactionLevel | undefined, read: TReadBatches, mapRow: TMapRow, options?: IRowStreamOptions): RowStream {
    return level ? level.#openStream(read, false, options, mapRow) : new RowStream(read, options, mapRow)
  }

  public static async callStream(level: TransactionLevel | undefined, read: TReadBatches, options?: IRowStreamOptions): Promise<RowStream> {
    const stream = level ? level.#openStream(read, true, options) : new RowStream(read, options)
    return stream.opened()
  }

  public static async reportingFailure<T>(level: TransactionLevel | undefined, call: () => PromiseLike<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      level?.fail(error)
      throw error
    }
  }

  public refuseCommitIfFailed(): void {
    if (this.#failed) {
      throw TransactionRolledBackError.commitRefused(this.#firstError)
    }
  }

  public async admitCall(): Promise<void> {
    this.#refuseWhileConnectionIsTaken()
    await this.ready()
  }

  public async runNested<T>(open: () => Promise<T>): Promise<T> {
    this.#refuseWhileConnectionIsTaken()
    this.#openNested += 1
    try {
      await this.ready()
      return await open()
    } finally {
      this.#openNested -= 1
    }
  }

  public async runBulkInsert<T>(insert: () => Promise<T>): Promise<T> {
    this.#refuseWhileConnectionIsTaken()
    this.#isBulkInserting = true
    try {
      await this.ready()
      return await insert()
    } finally {
      this.#isBulkInserting = false
    }
  }

  public async run<T>(callback: () => Promise<T>): Promise<T> {
    try {
      const value = await callback()
      this.#cutStreams()
      await this.#endedStreamsReleased()
      this.refuseCommitIfFailed()
      await this.finishCalls()
      this.refuseCommitIfFailed()
      return value
    } catch (error) {
      this.#cutStreams()
      await this.stopCalls()
      await this.#endedStreamsReleased()
      throw error
    }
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

  public async ready(): Promise<void> {
    await this.#endedStreamsReleased()
    this.#refuseCallIfFailed()
  }

  protected earlierCallsSent(): Promise<void> {
    return Promise.resolve()
  }

  protected finishCalls(): Promise<void> {
    return Promise.resolve()
  }

  protected stopCalls(): Promise<void> {
    return Promise.resolve()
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

  #refuseCallIfFailed(): void {
    if (this.#failed) {
      throw TransactionRolledBackError.callRefused(this.#firstError)
    }
  }

  #refuseWhileConnectionIsTaken(): void {
    this.#refuseCallIfFailed()
    if (this.#hasOpenStream()) {
      throw callBesideStream()
    }
    if (this.#isBulkInserting) {
      throw callBesideBulkInsert()
    }
  }

  #hasOpenStream(): boolean {
    return [...this.#streams].some(({ isOpen }) => isOpen)
  }

  #openStream(read: TReadBatches, isCall: boolean, options?: IRowStreamOptions, mapRow?: TMapRow): RowStream {
    this.#refuseWhileConnectionIsTaken()
    if (this.#openNested > 0) {
      throw streamBesideNested()
    }
    this.#isStreamSent = false
    const stream = new RowStream((reading) => this.#readOnceAdmitted(read, reading, isCall), options, mapRow)
    this.#streams.add(stream)
    void stream.released.then(() => this.#streams.delete(stream))
    return stream
  }

  async *#readOnceAdmitted(read: TReadBatches, { stopped }: IReading, isCall: boolean): TBatches {
    await this.ready()
    await this.earlierCallsSent()
    const mayStart = (): boolean => {
      if (isCall && stopped.aborted) {
        throw callAfterEnd()
      }
      this.#isStreamSent ||= !stopped.aborted
      return !stopped.aborted
    }
    try {
      yield* read({ stopped, mayStart })
    } catch (error) {
      this.fail(error)
      throw error
    }
  }

  #cutStreams(): void {
    for (const stream of this.#streams) {
      stream.destroy(new Error('The transaction ended before this stream was read to its end'))
    }
  }

  async #endedStreamsReleased(): Promise<void> {
    const ended = [...this.#streams].filter(({ isOpen }) => !isOpen)
    await Promise.all(ended.map(({ released }) => released))
  }
}
