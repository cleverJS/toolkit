import { DriverException, type EntityManager } from '@mikro-orm/core'

import { callAfterEnd } from './refusals'
import { TransactionLevel } from './TransactionLevel'

export class MikroTransactionLevel extends TransactionLevel {
  static readonly #byContext = new WeakMap<object, MikroTransactionLevel>()

  readonly #forks: WeakRef<EntityManager>[] = []
  #hasEnded = false

  public static of(em: EntityManager): MikroTransactionLevel | undefined {
    const context = em.getTransactionContext<object>()
    return context ? MikroTransactionLevel.#byContext.get(context) : undefined
  }

  public bind(transactionEm: EntityManager): void {
    const context = transactionEm.getTransactionContext<object>()
    if (context) {
      MikroTransactionLevel.#byContext.set(context, this)
    }
  }

  public assertOpen(): void {
    if (this.#hasEnded) {
      throw callAfterEnd()
    }
  }

  public override run<T>(callback: () => Promise<T>): Promise<T> {
    return super.run(async () => {
      try {
        return await callback()
      } finally {
        this.#hasEnded = true
      }
    })
  }

  public override async runBulkInsert<T>(insert: () => Promise<T>): Promise<T> {
    this.assertOpen()
    return super.runBulkInsert(insert)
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
