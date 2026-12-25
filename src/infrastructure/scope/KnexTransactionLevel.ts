import type { Knex } from 'knex'

import { knexDialectOf } from '../knexDialect'

import { callAfterEnd, MssqlTransactionCalls, nextTurn } from './MssqlTransactionCalls'
import { TransactionLevel } from './TransactionLevel'

export class KnexTransactionLevel extends TransactionLevel {
  static readonly #byTransaction = new WeakMap<Knex, KnexTransactionLevel>()

  readonly #transaction: Knex.Transaction
  readonly #outer?: KnexTransactionLevel
  #mssqlCalls?: MssqlTransactionCalls
  #hasEnded = false

  public constructor(transaction: Knex.Transaction, outer?: KnexTransactionLevel) {
    super()
    this.#transaction = transaction
    this.#outer = outer
  }

  public static of(connection: Knex): KnexTransactionLevel | undefined {
    return KnexTransactionLevel.#byTransaction.get(connection)
  }

  public static open(transaction: Knex.Transaction, outer?: KnexTransactionLevel): KnexTransactionLevel {
    const level = new KnexTransactionLevel(transaction, outer)
    KnexTransactionLevel.#byTransaction.set(transaction, level)
    return level
  }

  public get hasOuterEnded(): boolean {
    return this.#outer?.hasEnded ?? false
  }

  public get hasEnded(): boolean {
    return this.#hasEnded || this.hasOuterEnded
  }

  public isWithin(level: KnexTransactionLevel): boolean {
    return this === level || (this.#outer?.isWithin(level) ?? false)
  }

  public override async admitCall(): Promise<void> {
    await super.admitCall()
    if (this.hasEnded) {
      throw callAfterEnd()
    }
    const refusal = this.#mssqlCalls?.refusal()
    if (refusal) {
      this.fail(refusal)
      throw refusal
    }
  }

  public override async run<T>(callback: () => Promise<T>): Promise<T> {
    if (knexDialectOf(this.#transaction) !== 'mssql') {
      return super.run(callback)
    }
    const calls = (this.#outer && this.#outer.#mssqlCalls) ?? (await MssqlTransactionCalls.of(this.#transaction))
    calls.takeOver(this.#transaction, this)
    this.#mssqlCalls = calls
    try {
      const value = await super.run(callback)
      await nextTurn()
      this.#hasEnded = true
      await calls.finish(this)
      this.refuseCommitIfFailed()
      return value
    } catch (error) {
      this.#hasEnded = true
      await calls.stop(this)
      throw error
    }
  }

  public settled(): void {
    this.#mssqlCalls?.goOn(this)
  }

  public override fail(error: unknown): void {
    super.fail(error instanceof AggregateError ? error.errors : error)
  }
}
