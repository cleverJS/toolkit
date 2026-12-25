import { Pool } from 'pg'

import { IdentityMapper, IRepository, MikroIdentityMapper } from '../../../src'
import { KnexRepository } from '../../../src/knex'
import { IMikroBulkInsertStrategy, MikroRepository, MssqlBulkLoadBulkInsertStrategy, PostgresCopyBulkInsertStrategy } from '../../../src/mikro'

import { itemsStream } from './calls'
import { closeKnexLedger, connectKnexLedger, IKnexItem, openKnexLedger, TDatabase } from './knexLedger'
import { closeLedger, connectLedger, IItem, ItemEntity, itemsThrough, openLedger } from './ledger'

export interface ICodeRow {
  id: number
  code: string
}

export type TItems = IRepository<ICodeRow, 'id'>
export type TFailingPart = 'strategy' | 'hook' | 'mapper'

export interface ISide {
  items: TItems
  itemsFailingIn(part: TFailingPart, failure: Error): TItems
  itemsWithoutConnection(): Promise<{ items: TItems; message: string }>
  transaction<T>(fn: () => Promise<T>): Promise<T>
  close(): Promise<void>
}

export interface ISideKind {
  createTable(database: TDatabase, rows: { code: string }[]): Promise<{ dropTable: () => Promise<void> }>
  connect(database: TDatabase, poolSize: number): Promise<ISide>
}

function throwing(failure: Error): () => never {
  return () => {
    throw failure
  }
}

export const knexSide: ISideKind = {
  createTable: async (database, rows) => {
    const ledger = await openKnexLedger(database)
    await ledger.items.bulkInsert(itemsStream(rows))
    return { dropTable: () => closeKnexLedger(ledger) }
  },
  connect: async (database, poolSize) => {
    const ledger = connectKnexLedger(database, {}, poolSize)
    return {
      items: ledger.items,
      itemsFailingIn: (part, failure) =>
        new KnexRepository<IKnexItem, IKnexItem, 'id'>(
          ledger.scope,
          Object.assign(new IdentityMapper<IKnexItem>(), part === 'mapper' ? { toEntity: throwing(failure) } : {}),
          {
            table: 'kro_items',
            primary: ['id'],
            conditionRegistry: ledger.conditionRegistry,
            hooks: part === 'hook' ? { beforeInsert: throwing(failure) } : undefined,
            bulkInsertStrategy: part === 'strategy' ? { execute: () => Promise.reject(failure) } : undefined,
          }
        ),
      itemsWithoutConnection: async () => {
        const closed = connectKnexLedger(database)
        await closed.db.destroy()
        return { items: closed.items, message: 'Unable to acquire a connection' }
      },
      transaction: (fn) => ledger.scope.transaction(fn),
      close: () => ledger.db.destroy(),
    }
  },
}

function strategyWithoutConnection(database: TDatabase): { strategy: IMikroBulkInsertStrategy; message: string } {
  if (database === 'mssql') {
    const message = 'the server cannot be reached'
    const factory = { acquire: () => Promise.reject(new Error(message)), release: () => undefined }
    return { strategy: new MssqlBulkLoadBulkInsertStrategy({ factory }), message }
  }
  return { strategy: new PostgresCopyBulkInsertStrategy({ pool: new Pool({ host: '127.0.0.1', port: 1 }) }), message: 'ECONNREFUSED' }
}

export const mikroSide: ISideKind = {
  createTable: async (database, rows) => {
    const ledger = await openLedger(database)
    await ledger.items.bulkInsert(itemsStream(rows))
    return { dropTable: () => closeLedger(ledger) }
  },
  connect: async (database, poolSize) => {
    const ledger = await connectLedger(database, {}, [], poolSize)
    return {
      items: ledger.items,
      itemsFailingIn: (part, failure) =>
        new MikroRepository<ItemEntity, IItem, 'id'>(
          ledger.scope,
          Object.assign(new MikroIdentityMapper<IItem, ItemEntity>(ItemEntity), part === 'mapper' ? { toEntity: throwing(failure) } : {}),
          {
            entityClass: ItemEntity,
            conditionRegistry: ledger.conditionRegistry,
            hooks: part === 'hook' ? { beforeInsert: throwing(failure) } : undefined,
            bulkInsertStrategy: part === 'strategy' ? { execute: () => Promise.reject(failure) } : undefined,
          }
        ),
      itemsWithoutConnection: () => {
        const { strategy, message } = strategyWithoutConnection(database)
        return Promise.resolve({ items: itemsThrough(ledger, strategy), message })
      },
      transaction: (fn) => ledger.scope.transaction(fn),
      close: () => ledger.orm.close(true),
    }
  },
}
