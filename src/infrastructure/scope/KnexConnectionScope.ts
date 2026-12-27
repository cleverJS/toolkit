import type { Knex } from 'knex'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Readable } from 'node:stream'
import type { Connection, Request } from 'tedious'

import { knexDialectOf } from '../knexDialect'
import { knexRows, TKnexRead } from '../stream/knexRows'
import { IRowStreamOptions, unsupportedByStream } from '../stream/RowStream'

import { IConnectionScope, TransactionOptions } from './IConnectionScope'
import { ITransactionLock } from './ITransactionLock'
import { KnexTransactionLevel } from './KnexTransactionLevel'
import { ILockTransaction, takeTransactionLock, TLockOptions } from './takeTransactionLock'

type TRows = Record<string, unknown>[]
type TPooledConnection = Connection & { __knexTxId?: string; __knex__disposed?: unknown }

interface IMssqlClient extends Knex.Client {
  driver: { Request: typeof Request }
}

export class KnexConnectionScope implements IConnectionScope<Knex>, ITransactionLock {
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
    const open = (): Promise<T> => this.#open(fn, options, outer, outerLevel)
    return outerLevel ? outerLevel.runNested(open) : open()
  }

  async #open<T>(fn: () => Promise<T>, options?: TransactionOptions, outer?: Knex.Transaction, outerLevel?: KnexTransactionLevel): Promise<T> {
    const opened: { level?: KnexTransactionLevel } = {}
    try {
      const failure: { afterOuterEnded?: unknown } = {}
      const knex = outer ?? this.knex
      const value = await KnexConnectionScope.#withConfig(knex, options, (config) =>
        knex
          .transaction((trx) => {
            opened.level = KnexTransactionLevel.open(trx, outerLevel)
            return this.#runLevel(opened.level, () => this.als.run(trx, fn), failure)
          }, config)
          .finally(() => opened.level?.settled())
      )
      if ('afterOuterEnded' in failure) {
        throw failure.afterOuterEnded
      }
      return value as T
    } catch (rejection) {
      if (knexDialectOf(this.knex) !== 'mssql') {
        throw rejection
      }
      const error = KnexConnectionScope.#errorBeforeRollback(rejection)
      if (outer && outerLevel) {
        await outerLevel.failIfServerEndedTransaction(() => KnexConnectionScope.#isTransactionOpen(outer), error)
      }
      throw error
    }
  }

  public async lock(name: string, options: TLockOptions): Promise<void> {
    await takeTransactionLock(KnexConnectionScope.#lockTransactionOf(this.als.getStore()), name, options)
  }

  public async stream<R>(query: TKnexRead<R>, options?: IRowStreamOptions): Promise<Readable & AsyncIterable<R>> {
    const knex = this.getConnection()
    const level = KnexTransactionLevel.of(knex)
    const rows = knexRows(knex, query, level)
    if (!rows) {
      throw unsupportedByStream(knexDialectOf(knex))
    }
    return KnexTransactionLevel.callStream(level, rows, options)
  }

  static #lockTransactionOf(transaction: Knex.Transaction | undefined): ILockTransaction | undefined {
    const level = transaction && KnexTransactionLevel.of(transaction)
    return (
      level && {
        level,
        dialect: () => knexDialectOf(transaction),
        query: async (sql, params) => {
          const result = await transaction.raw<TRows | { rows: TRows }>(sql, params as Knex.RawBinding[])
          return Array.isArray(result) ? result : result.rows
        },
      }
    )
  }

  static async #withConfig<T>(knex: Knex, options: TransactionOptions | undefined, run: (config: Knex.TransactionConfig) => Promise<T>): Promise<T> {
    const isolationLevel = options?.isolationLevel
    const config = { isolationLevel, doNotRejectOnRollback: false }
    const levelStaysOnConnection = isolationLevel && !knex.isTransaction && knexDialectOf(knex) === 'mssql'
    if (!levelStaysOnConnection) {
      return run(config)
    }

    const client = knex.client as IMssqlClient
    const connection = (await client.acquireConnection()) as TPooledConnection
    try {
      return await run({ ...config, connection })
    } finally {
      delete connection.__knexTxId
      await KnexConnectionScope.#restoreLevel(client, connection)
      await client.releaseConnection(connection)
    }
  }

  static async #restoreLevel({ driver }: IMssqlClient, connection: TPooledConnection): Promise<void> {
    try {
      await new Promise<void>((resolve, reject) => {
        const level = connection.getIsolationLevelText(connection.config.options.connectionIsolationLevel)
        const request = new driver.Request(`set transaction isolation level ${level}`, (error) => (error ? reject(error) : resolve()))
        connection.execSqlBatch(request)
      })
    } catch (error) {
      connection.__knex__disposed ??= error
    }
  }

  static #errorBeforeRollback(rejection: unknown): unknown {
    return (rejection as { originalError?: unknown } | undefined)?.originalError ?? rejection
  }

  static async #isTransactionOpen(transaction: Knex.Transaction): Promise<boolean> {
    const rows = await transaction.raw<{ trancount: number }[]>('select @@trancount as trancount')
    return rows[0]?.trancount > 0
  }

  async #runLevel<T>(level: KnexTransactionLevel, fn: () => Promise<T>, failure: { afterOuterEnded?: unknown }): Promise<T | undefined> {
    try {
      return await level.run(fn)
    } catch (error) {
      if (level.hasOuterEnded) {
        failure.afterOuterEnded = error
        return undefined
      }
      throw error
    }
  }
}
