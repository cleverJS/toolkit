import { DriverException, type EntityManager } from '@mikro-orm/core'

import { TransactionRolledBackError } from './TransactionRolledBackError'

export class MikroTransactionLevel {
  static readonly #byContext = new WeakMap<object, MikroTransactionLevel>()

  readonly #forks: EntityManager[] = []
  #context?: object
  #failed = false
  #firstError: unknown

  public static of(em: EntityManager): MikroTransactionLevel | undefined {
    const context = em.getTransactionContext<object>()
    return context ? MikroTransactionLevel.#byContext.get(context) : undefined
  }

  public get hasFailed(): boolean {
    return this.#failed
  }

  public bind(transactionEm: EntityManager): void {
    this.#context = transactionEm.getTransactionContext<object>()
    if (this.#context) {
      MikroTransactionLevel.#byContext.set(this.#context, this)
    }
  }

  public adopt(fork: EntityManager): void {
    this.#forks.push(fork)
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

  public failOnDatabaseError(error: unknown): void {
    if (error instanceof DriverException) {
      this.fail(error)
    }
  }

  public fail(error: unknown): void {
    if (this.#failed) {
      return
    }
    this.#failed = true
    this.#firstError = MikroTransactionLevel.#singleErrorOf(error)
  }

  public close(outer: EntityManager): void {
    if (this.#context) {
      MikroTransactionLevel.#byContext.delete(this.#context)
    }
    const outerContext = outer.getTransactionContext<object>()
    const outerLevel = MikroTransactionLevel.of(outer)
    for (const fork of this.#forks.splice(0)) {
      fork.setTransactionContext(outerContext)
      outerLevel?.adopt(fork)
    }
  }

  public closeAfterFailure(outer: EntityManager): void {
    try {
      this.close(outer)
    } catch {
      this.#forks.length = 0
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
}
