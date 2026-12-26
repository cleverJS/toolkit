import { DriverException, type EntityManager } from '@mikro-orm/core'

import { TransactionLevel } from './TransactionLevel'

export class MikroTransactionLevel extends TransactionLevel {
  static readonly #byContext = new WeakMap<object, MikroTransactionLevel>()

  readonly #forks: WeakRef<EntityManager>[] = []
  #context?: object

  public static of(em: EntityManager): MikroTransactionLevel | undefined {
    const context = em.getTransactionContext<object>()
    return context ? MikroTransactionLevel.#byContext.get(context) : undefined
  }

  public bind(transactionEm: EntityManager): void {
    this.#context = transactionEm.getTransactionContext<object>()
    if (this.#context) {
      MikroTransactionLevel.#byContext.set(this.#context, this)
    }
  }

  public adopt(fork: EntityManager): void {
    this.#forks.push(new WeakRef(fork))
  }

  public failOnDatabaseError(error: unknown): void {
    if (error instanceof DriverException) {
      this.fail(error)
    }
  }

  public close(outer: EntityManager): void {
    if (this.#context) {
      MikroTransactionLevel.#byContext.delete(this.#context)
    }
    const outerContext = outer.getTransactionContext<object>()
    const outerLevel = MikroTransactionLevel.of(outer)
    for (const reference of this.#forks.splice(0)) {
      const fork = reference.deref()
      if (fork) {
        fork.setTransactionContext(outerContext)
        outerLevel?.adopt(fork)
      }
    }
  }

  public closeAfterFailure(outer: EntityManager): void {
    try {
      this.close(outer)
    } catch {
      this.#forks.length = 0
    }
  }
}
