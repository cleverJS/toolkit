import { EntityManager, IsolationLevel as MikroIsolationLevel } from '@mikro-orm/core'
import { type Kysely, sql } from 'kysely'
import { AsyncLocalStorage } from 'node:async_hooks'

import { detectKyselyDialect, KyselyDialect } from '../bulk-insert/mikro/detectKyselyDialect'

import { IConnectionScope, IsolationLevel, TransactionOptions } from './IConnectionScope'
import { ITransactionLock } from './ITransactionLock'
import { MikroTransactionLevel } from './MikroTransactionLevel'
import { ILockTransaction, takeTransactionLock, TLockOptions } from './takeTransactionLock'

const isolationLevelMap: Record<IsolationLevel, MikroIsolationLevel> = {
  'read uncommitted': MikroIsolationLevel.READ_UNCOMMITTED,
  'read committed': MikroIsolationLevel.READ_COMMITTED,
  'repeatable read': MikroIsolationLevel.REPEATABLE_READ,
  serializable: MikroIsolationLevel.SERIALIZABLE,
}

export class MikroConnectionScope implements IConnectionScope<EntityManager>, ITransactionLock {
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
    await MikroTransactionLevel.of(outer)?.admitCall()
    const level = new MikroTransactionLevel()
    let result: T
    try {
      result = await outer.transactional(
        (txEm) => {
          level.bind(txEm)
          return level.run(() => this.als.run(txEm, fn))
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

  public async lock(name: string, options: TLockOptions): Promise<void> {
    await takeTransactionLock(MikroConnectionScope.#lockTransactionOf(this.als.getStore()), name, options)
  }

  static #lockTransactionOf(em: EntityManager | undefined): ILockTransaction | undefined {
    const level = em && MikroTransactionLevel.of(em)
    const transaction = em?.getTransactionContext<Kysely<unknown>>()
    return (
      level &&
      transaction && {
        level,
        dialect: () => detectKyselyDialect(transaction),
        query: async (text, params) => {
          const fragments = text.split('?') as unknown as TemplateStringsArray
          const { rows } = await sql<Record<string, unknown>>(fragments, ...params).execute(transaction)
          return rows
        },
      }
    )
  }

  static async #failOuterIfServerEndedTransaction(outer: EntityManager, error: unknown): Promise<void> {
    const outerLevel = MikroTransactionLevel.of(outer)
    if (outerLevel && MikroConnectionScope.#dialectOf(outer) === 'mssql') {
      await outerLevel.failIfServerEndedTransaction(() => MikroConnectionScope.#isTransactionOpen(outer), error)
    }
  }

  static #dialectOf(em: EntityManager): KyselyDialect {
    return detectKyselyDialect((em as unknown as { getKysely(): Kysely<any> }).getKysely())
  }

  static async #isTransactionOpen(em: EntityManager): Promise<boolean> {
    const rows = (await em.getConnection().execute('select @@trancount as trancount', [], 'all', em.getTransactionContext())) as {
      trancount: number
    }[]
    return rows[0]?.trancount > 0
  }
}
