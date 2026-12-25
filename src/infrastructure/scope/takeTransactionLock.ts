import type { ITransactionLock } from './ITransactionLock'
import { LockNotGrantedError } from './LockNotGrantedError'
import type { TransactionLevel } from './TransactionLevel'

export type TLockOptions = Parameters<ITransactionLock['lock']>[1]

export interface ILockTransaction {
  readonly level: TransactionLevel
  readonly dialect: () => string
  readonly query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>
}

type TLockRequest = Required<TLockOptions> & { name: string }

const MAX_NAME_LENGTH = 255
const MAX_WAIT_MS = 2_147_483_647

const POSTGRES_LOCK_TIMEOUT = '55P03'
const POSTGRES_STALE_READ_LEVELS: unknown[] = ['repeatable read', 'serializable']
const POSTGRES_SETTINGS = "select current_setting('transaction_isolation') as isolation, current_setting('lock_timeout') as lock_timeout"
const POSTGRES_SET_LOCK_TIMEOUT = "select set_config('lock_timeout', ?, true)"

const MSSQL_LOCK =
  'declare @result int; ' +
  "exec @result = sp_getapplock @Resource = ?, @LockMode = ?, @LockOwner = 'Transaction', @LockTimeout = ?; " +
  'select @result as result'

export async function takeTransactionLock(transaction: ILockTransaction | undefined, name: string, options: TLockOptions): Promise<void> {
  if (!transaction) {
    throw new Error('lock() needs an open transaction: call it inside scope.transaction()')
  }
  await transaction.level.admitCall()
  try {
    const { waitMs, mode = 'exclusive' } = options
    assertName(name)
    assertWait(waitMs)
    assertMode(mode)
    await takeLock(transaction, { name, waitMs, mode })
  } catch (error) {
    transaction.level.fail(error)
    throw error
  }
}

function assertName(name: string): void {
  if (!(name.length >= 1 && name.length <= MAX_NAME_LENGTH)) {
    throw new Error(`The name of a lock must be 1 to ${MAX_NAME_LENGTH} characters long`)
  }
}

function assertWait(waitMs: number): void {
  if (!(Number.isInteger(waitMs) && waitMs >= 0 && waitMs <= MAX_WAIT_MS)) {
    throw new Error(`waitMs must be an integer from 0 to ${MAX_WAIT_MS}, got ${waitMs}`)
  }
}

function assertMode(mode: string): void {
  if (mode !== 'exclusive' && mode !== 'shared') {
    throw new Error(`mode must be "exclusive" or "shared", got "${mode}"`)
  }
}

async function takeLock(transaction: ILockTransaction, request: TLockRequest): Promise<void> {
  const dialect = transaction.dialect()
  switch (dialect) {
    case 'postgres':
    case 'postgresql':
      return takePostgresLock(transaction, request)
    case 'mssql':
      return takeMssqlLock(transaction, request)
    default:
      throw new Error(`lock() supports only PostgreSQL and SQL Server, this connection is "${dialect}"`)
  }
}

async function takePostgresLock({ query }: ILockTransaction, { name, waitMs, mode }: TLockRequest): Promise<void> {
  const [settings] = await query(POSTGRES_SETTINGS, [])
  if (POSTGRES_STALE_READ_LEVELS.includes(settings.isolation)) {
    throw new Error(
      `lock() does not work in "${String(settings.isolation)}" on PostgreSQL: ` +
        'a read after the wait does not see what the previous holder committed. Use "read committed"'
    )
  }

  const suffix = mode === 'shared' ? '_shared' : ''
  const [attempt] = await query(`select pg_try_advisory_xact_lock${suffix}(hashtextextended(?, 0)) as granted`, [name])
  if (attempt.granted === true) {
    return
  }
  if (waitMs === 0) {
    throw new LockNotGrantedError(name, 'timeout')
  }

  await query(POSTGRES_SET_LOCK_TIMEOUT, [String(waitMs)])
  try {
    await query(`select pg_advisory_xact_lock${suffix}(hashtextextended(?, 0))`, [name])
  } catch (error) {
    throw (error as { code?: unknown }).code === POSTGRES_LOCK_TIMEOUT ? new LockNotGrantedError(name, 'timeout', error) : error
  }
  await query(POSTGRES_SET_LOCK_TIMEOUT, [settings.lock_timeout])
}

async function takeMssqlLock({ query }: ILockTransaction, { name, waitMs, mode }: TLockRequest): Promise<void> {
  const rows = await query(MSSQL_LOCK, [name, mode === 'shared' ? 'Shared' : 'Exclusive', waitMs])
  const result = rows[0]?.result
  switch (result) {
    case 0:
    case 1:
      return
    case -1:
      throw new LockNotGrantedError(name, 'timeout')
    case -3:
      throw new LockNotGrantedError(name, 'deadlock')
    default:
      throw new Error(`sp_getapplock gave an unexpected result: ${String(result)}`)
  }
}
