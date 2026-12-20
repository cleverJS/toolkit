import { EntityManager, IsolationLevel as MikroIsolationLevel } from '@mikro-orm/core'
import type { Kysely } from 'kysely'
import { AsyncLocalStorage } from 'node:async_hooks'

import { detectKyselyDialect } from '../bulk-insert/mikro/detectKyselyDialect'

import { IConnectionScope, IsolationLevel, TransactionOptions } from './IConnectionScope'
import { MikroTransactionLevel } from './MikroTransactionLevel'

const isolationLevelMap: Record<IsolationLevel, MikroIsolationLevel> = {
  'read uncommitted': MikroIsolationLevel.READ_UNCOMMITTED,
  'read committed': MikroIsolationLevel.READ_COMMITTED,
  'repeatable read': MikroIsolationLevel.REPEATABLE_READ,
  serializable: MikroIsolationLevel.SERIALIZABLE,
}

export class MikroConnectionScope implements IConnectionScope<EntityManager> {
  private readonly als = new AsyncLocalStorage<EntityManager>()

  public constructor(private readonly em: EntityManager) {}

  public getConnection(): EntityManager {
    return this.als.getStore() ?? this.em
  }

  public isInTransaction(): boolean {
    return this.als.getStore() !== undefined
  }

  public async transaction<T>(fn: () => Promise<T>, options?: TransactionOptions): Promise<T> {
    const outer = this.getConnection()
    MikroTransactionLevel.of(outer)?.refuseCallIfFailed()
    const level = new MikroTransactionLevel()
    let result: T
    try {
      result = await outer.transactional(
        async (txEm) => {
          level.bind(txEm)
          const value = await this.als.run(txEm, fn)
          level.refuseCommitIfFailed()
          return value
        },
        options?.isolationLevel ? { isolationLevel: isolationLevelMap[options.isolationLevel] } : undefined
      )
    } catch (error) {
      level.closeAfterFailure(outer)
      await MikroConnectionScope.#failOuterIfServerEndedTransaction(outer, error)
      throw error
    }
    level.close(outer)
    return result
  }

  static async #failOuterIfServerEndedTransaction(outer: EntityManager, error: unknown): Promise<void> {
    const outerLevel = MikroTransactionLevel.of(outer)
    if (!outerLevel || outerLevel.hasFailed || !MikroConnectionScope.#isSqlServer(outer)) {
      return
    }
    if (!(await MikroConnectionScope.#isTransactionOpen(outer))) {
      outerLevel.fail(error)
    }
  }

  static #isSqlServer(em: EntityManager): boolean {
    return detectKyselyDialect((em as unknown as { getKysely(): Kysely<any> }).getKysely()) === 'mssql'
  }

  static async #isTransactionOpen(em: EntityManager): Promise<boolean> {
    try {
      const rows = (await em.getConnection().execute('select @@trancount as trancount', [], 'all', em.getTransactionContext())) as {
        trancount: number
      }[]
      return rows[0]?.trancount > 0
    } catch {
      return false
    }
  }
}
