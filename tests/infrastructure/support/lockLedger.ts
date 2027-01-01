import type { Readable } from 'node:stream'
import { vi } from 'vitest'

import { IConnectionScope, ITransactionLock } from '../../../src'

import { rejectionOf } from './calls'
import {
  closeKnexLedger,
  connectKnexLedger,
  IKnexLedger,
  openKnexLedger,
  seedKnexLedger,
  TDatabase,
  withRowsView as withKnexRowsView,
} from './knexLedger'
import { closeLedger, connectLedger, ILedger, openLedger, seedLedger, withRowsView as withMikroRowsView } from './ledger'

export type TEngine = 'MikroORM' | 'Knex'
export type TLockMode = 'exclusive' | 'shared'
export type TRow = Record<string, unknown>

export interface ILockLedger {
  scope: IConnectionScope & ITransactionLock
  sentSql: () => string[]
  insert: (code: string) => Promise<unknown>
  execute: (sql: string) => Promise<TRow[]>
  codes: () => Promise<string[]>
  seed: () => Promise<void>
  withRowsView: <T>(value: string, use: (ledger: ILockLedger, stream: () => Readable) => Promise<T>) => Promise<T>
  disconnect: () => Promise<void>
  close: () => Promise<void>
}

export interface IOpenTransaction {
  commit: () => Promise<void>
  rollback: () => Promise<void>
}

function waitingSessionsSql(database: TDatabase): string {
  return database === 'mssql'
    ? "select request_session_id as id from sys.dm_tran_locks where resource_type = 'APPLICATION' and request_status = 'WAIT'"
    : "select pid as id from pg_locks where locktype = 'advisory' and not granted"
}

async function codesIn(ledger: Pick<ILockLedger, 'execute'>, table: string): Promise<string[]> {
  const rows = await ledger.execute(`select code from ${table} where code <> 'dup' order by code`)
  return rows.map((row) => String(row.code))
}

function overMikro(ledger: ILedger): ILockLedger {
  const execute = (sql: string): Promise<TRow[]> => {
    const em = ledger.scope.getConnection()
    return em.getConnection().execute<TRow[]>(sql, [], 'all', em.getTransactionContext<object>())
  }
  return {
    scope: ledger.scope,
    sentSql: () => [...ledger.sqlTexts],
    insert: (code) => ledger.items.insert({ code }),
    execute,
    codes: () => codesIn({ execute }, 'ro_items'),
    seed: () => seedLedger(ledger),
    withRowsView: (value, use) => withMikroRowsView(ledger, value, (viewLedger, rows) => use(overMikro(viewLedger), () => rows.stream({}))),
    disconnect: () => ledger.orm.close(true),
    close: () => closeLedger(ledger),
  }
}

function overKnex(ledger: IKnexLedger): ILockLedger {
  const execute = async (sql: string): Promise<TRow[]> => {
    const result = await ledger.scope.getConnection().raw<TRow[] | { rows: TRow[] }>(sql)
    return Array.isArray(result) ? result : result.rows
  }
  return {
    scope: ledger.scope,
    sentSql: () => ledger.sent.map(({ sql }) => sql),
    insert: (code) => ledger.items.insert({ code }),
    execute,
    codes: () => codesIn({ execute }, 'kro_items'),
    seed: () => seedKnexLedger(ledger),
    withRowsView: (value, use) => withKnexRowsView(ledger, value, (rows) => use(overKnex(ledger), () => rows.stream({}))),
    disconnect: () => ledger.db.destroy(),
    close: () => closeKnexLedger(ledger),
  }
}

export async function openLockLedger(engine: TEngine, database: TDatabase): Promise<ILockLedger> {
  return engine === 'Knex' ? overKnex(await openKnexLedger(database)) : overMikro(await openLedger(database))
}

export async function connectImpatientLockLedger(engine: TEngine, requestTimeout: number): Promise<ILockLedger> {
  return engine === 'Knex'
    ? overKnex(connectKnexLedger('mssql', { requestTimeout }))
    : overMikro(await connectLedger('mssql', { options: { requestTimeout } }))
}

export async function openTransaction(ledger: Pick<ILockLedger, 'scope'>, work: () => Promise<unknown>): Promise<IOpenTransaction> {
  const undone = new Error('undone')
  let commit = (): void => {}
  let rollback = (): void => {}
  const end = new Promise<void>((resolve, reject) => {
    commit = resolve
    rollback = () => reject(undone)
  })

  let transaction: Promise<void> = Promise.resolve()
  await new Promise<void>((opened, failed) => {
    transaction = ledger.scope.transaction(async () => {
      await work()
      opened()
      await end
    })
    transaction.catch(failed)
  })

  return {
    commit: async () => {
      commit()
      await transaction
    },
    rollback: async () => {
      rollback()
      const error = await rejectionOf(transaction)
      if (error !== undone) {
        throw error
      }
    },
  }
}

export function holdLock(ledger: Pick<ILockLedger, 'scope'>, name: string, mode?: TLockMode): Promise<IOpenTransaction> {
  return openTransaction(ledger, () => ledger.scope.lock(name, { waitMs: 0, mode }))
}

export async function whileHeld<T>(ledger: ILockLedger, name: string, use: (held: IOpenTransaction) => Promise<T>, mode?: TLockMode): Promise<T> {
  const held = await holdLock(ledger, name, mode)
  try {
    return await use(held)
  } finally {
    await held.commit()
  }
}

export async function untilSomeoneWaits(ledger: ILockLedger, database: TDatabase): Promise<void> {
  await vi.waitFor(
    async () => {
      if ((await ledger.execute(waitingSessionsSql(database))).length === 0) {
        throw new Error('no session waits for a lock')
      }
    },
    { timeout: 3000, interval: 20 }
  )
}

export function meetingOf(count: number): () => Promise<void> {
  let arrived = 0
  let start = (): void => {}
  const everyoneArrived = new Promise<void>((resolve) => {
    start = resolve
  })
  return () => {
    arrived += 1
    if (arrived === count) {
      start()
    }
    return everyoneArrived
  }
}
