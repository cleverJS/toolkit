import type { Knex } from 'knex'

import { TransactionLevel } from './TransactionLevel'

export class KnexTransactionLevel extends TransactionLevel {
  static readonly #byTransaction = new WeakMap<Knex, KnexTransactionLevel>()

  public static of(connection: Knex): KnexTransactionLevel | undefined {
    return KnexTransactionLevel.#byTransaction.get(connection)
  }

  public static open(transaction: Knex.Transaction): KnexTransactionLevel {
    const level = new KnexTransactionLevel()
    KnexTransactionLevel.#byTransaction.set(transaction, level)
    return level
  }

  public override fail(error: unknown): void {
    super.fail(error instanceof AggregateError ? error.errors : error)
  }
}
