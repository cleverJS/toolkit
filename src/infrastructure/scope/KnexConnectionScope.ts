import type { Knex } from 'knex'
import { AsyncLocalStorage } from 'node:async_hooks'

import { IConnectionScope, TransactionOptions } from './IConnectionScope'
import { KnexTransactionLevel } from './KnexTransactionLevel'

export class KnexConnectionScope implements IConnectionScope<Knex> {
  private readonly als = new AsyncLocalStorage<Knex.Transaction>()

  public constructor(private readonly knex: Knex) {}

  public getConnection(): Knex {
    return this.als.getStore() ?? this.knex
  }

  public isInTransaction(): boolean {
    return this.als.getStore() !== undefined
  }

  public async transaction<T>(fn: () => Promise<T>, options?: TransactionOptions): Promise<T> {
    const outer = this.als.getStore()
    const outerLevel = outer ? KnexTransactionLevel.of(outer) : undefined
    await outerLevel?.admitCall()
    try {
      return await (outer ?? this.knex).transaction(
        (trx) => KnexTransactionLevel.open(trx).run(() => this.als.run(trx, fn)),
        options?.isolationLevel ? { isolationLevel: options.isolationLevel } : undefined
      )
    } catch (error) {
      if (outer && outerLevel && KnexConnectionScope.#dialectOf(outer) === 'mssql') {
        await outerLevel.failIfServerEndedTransaction(() => KnexConnectionScope.#isTransactionOpen(outer), error)
      }
      throw error
    }
  }

  static #dialectOf(connection: Knex): unknown {
    return (connection.client as { dialect?: unknown } | undefined)?.dialect
  }

  static async #isTransactionOpen(transaction: Knex.Transaction): Promise<boolean> {
    const rows = await transaction.raw<{ trancount: number }[]>('select @@trancount as trancount')
    return rows[0]?.trancount > 0
  }
}
