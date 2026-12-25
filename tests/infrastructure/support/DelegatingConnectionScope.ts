import { EntityManager } from '@mikro-orm/core'
import { AsyncLocalStorage } from 'node:async_hooks'

import { IConnectionScope, TransactionOptions } from '../../../src'
import { MikroConnectionScope } from '../../../src/mikro'

export class DelegatingConnectionScope implements IConnectionScope<EntityManager> {
  readonly #als = new AsyncLocalStorage<EntityManager>()

  public constructor(private readonly em: EntityManager) {}

  public getConnection(): EntityManager {
    return this.#als.getStore() ?? this.#fork()
  }

  public isInTransaction(): boolean {
    return this.#als.getStore()?.isInTransaction() ?? false
  }

  public async transaction<T>(fn: () => Promise<T>, options?: TransactionOptions): Promise<T> {
    const inner = new MikroConnectionScope(this.#fork())
    return inner.transaction(() => this.#als.run(inner.getConnection(), fn), options)
  }

  #fork(): EntityManager {
    return this.em.fork({ disableContextResolution: true, useContext: false })
  }
}
