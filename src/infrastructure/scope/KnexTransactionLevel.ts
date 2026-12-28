import type { Knex } from 'knex'

import { knexDialectOf } from '../knexDialect'

import { MssqlTransactionCalls, nextTurn } from './MssqlTransactionCalls'
import { callAfterEnd } from './refusals'
import { TransactionLevel } from './TransactionLevel'

export class KnexTransactionLevel extends TransactionLevel {
  static readonly #byTransaction = new WeakMap<Knex, KnexTransactionLevel>()

  readonly #transaction: Knex.Transaction
  readonly #outer?: KnexTransactionLevel
  #mssqlCalls?: MssqlTransactionCalls
  #hasEnded = false
  #hasSettled = false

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

  public get hasLeftConnection(): boolean {
    return this.#hasSettled || this.hasOuterEnded
  }

  public isWithin(level: KnexTransactionLevel): boolean {
    return this === level || (this.#outer?.isWithin(level) ?? false)
  }

  public override async run<T>(callback: () => Promise<T>): Promise<T> {
    if (knexDialectOf(this.#transaction) === 'mssql') {
      this.#mssqlCalls = (this.#outer && this.#outer.#mssqlCalls) ?? (await MssqlTransactionCalls.of(this.#transaction))
      this.#mssqlCalls.takeOver(this.#transaction, this)
    }
    return super.run(callback)
  }

  public inTurn(send: () => Promise<void>): Promise<void> {
    return this.#mssqlCalls ? this.#mssqlCalls.inTurn(this, send, { isStream: true }) : send()
  }

  public settled(): void {
    this.#hasSettled = true
    this.#mssqlCalls?.goOn(this)
  }

  public override fail(error: unknown): void {
    super.fail(error instanceof AggregateError ? error.errors : error)
  }

  public override async ready(): Promise<void> {
    await super.ready()
    const refusal = this.hasEnded || this.#transaction.isCompleted() ? callAfterEnd() : this.#mssqlCalls?.refusal()
    if (refusal) {
      this.fail(refusal)
      throw refusal
    }
  }

  protected override async earlierCallsSent(): Promise<void> {
    if (this.#mssqlCalls) {
      await nextTurn()
    }
  }

  protected override async finishCalls(): Promise<void> {
    if (this.#mssqlCalls) {
      await nextTurn()
      this.#hasEnded = true
      await this.#mssqlCalls.finish(this)
    }
  }

  protected override async stopCalls(): Promise<void> {
    if (this.#mssqlCalls) {
      this.#hasEnded = true
      await this.#mssqlCalls.stop(this)
    }
  }
}
