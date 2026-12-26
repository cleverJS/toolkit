import { EntityManager, IsolationLevel as MikroIsolationLevel } from '@mikro-orm/core'
import { type Kysely, sql } from 'kysely'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Readable } from 'node:stream'

import { detectKyselyDialect, KyselyDialect } from '../bulk-insert/mikro/detectKyselyDialect'
import { compileKyselyRead, kyselyRows, TKyselyRead } from '../stream/kyselyRows'
import { IRowStreamOptions, unsupportedByStream } from '../stream/RowStream'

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
    const outerLevel = MikroTransactionLevel.of(outer)
    const open = (): Promise<T> => this.#open(outer, new MikroTransactionLevel(), fn, options)
    return outerLevel ? outerLevel.runNested(open) : open()
  }

  async #open<T>(outer: EntityManager, level: MikroTransactionLevel, fn: () => Promise<T>, options?: TransactionOptions): Promise<T> {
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

  public async stream<R>(query: TKyselyRead<R>, options?: IRowStreamOptions): Promise<Readable & AsyncIterable<R>> {
    const em = this.getConnection()
    const kysely = MikroConnectionScope.#kyselyOf(em)
    const rows = kyselyRows(kysely, compileKyselyRead(kysely, query))
    if (!rows) {
      throw unsupportedByStream(detectKyselyDialect(kysely))
    }
    return MikroTransactionLevel.callStream(MikroTransactionLevel.of(em), rows, options)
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
    return detectKyselyDialect(MikroConnectionScope.#kyselyOf(em))
  }

  static #kyselyOf(em: EntityManager): Kysely<any> {
    return (em as unknown as { getKysely(): Kysely<any> }).getKysely()
  }

  static async #isTransactionOpen(em: EntityManager): Promise<boolean> {
    const rows = (await em.getConnection().execute('select @@trancount as trancount', [], 'all', em.getTransactionContext())) as {
      trancount: number
    }[]
    return rows[0]?.trancount > 0
  }
}
