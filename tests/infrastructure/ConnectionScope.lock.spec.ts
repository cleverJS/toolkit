import knex, { Knex } from 'knex'
import type { Readable } from 'node:stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { LockNotGrantedError, TransactionRolledBackError } from '../../src'
import { KnexConnectionScope } from '../../src/knex'

import {
  askForSecondRow,
  caught,
  failingRowOn,
  firstRowOf,
  isSqlServerConfigured,
  noFailingRow,
  outcomeOf,
  rejectionOf,
  settledWithin,
} from './support/calls'
import { TDatabase } from './support/knexLedger'
import {
  connectImpatientLockLedger,
  holdLock,
  ILockLedger,
  meetingOf,
  openLockLedger,
  openTransaction,
  TEngine,
  TLockMode,
  untilSomeoneWaits,
  whileHeld,
} from './support/lockLedger'

const NAME = 'orders:42'

const refusals: [string, number][] = [
  ['at once with waitMs 0', 0],
  ['after the wait with waitMs 200', 200],
]

describe.each<TEngine>(['MikroORM', 'Knex'])('scope.lock() through %s', (engine) => {
  describe('on PostgreSQL', () => {
    lockSuite(engine, 'postgresql')
    postgresLockSuite(engine)
  })

  describe.skipIf(!isSqlServerConfigured())('on SQL Server', () => {
    lockSuite(engine, 'mssql')
    sqlServerLockSuite(engine)
  })
})

describe('scope.lock() taken through one engine and asked for through the other', () => {
  describe('on PostgreSQL', () => {
    acrossEnginesSuite('postgresql')
  })

  describe.skipIf(!isSqlServerConfigured())('on SQL Server', () => {
    acrossEnginesSuite('mssql')
  })
})

describe('scope.lock() on a database it does not support', () => {
  let db: Knex

  beforeAll(() => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
  })

  afterAll(async () => {
    await db.destroy()
  })

  it('names the supported databases, sends nothing, and the transaction cannot commit', async () => {
    const scope = new KnexConnectionScope(db)
    const seen: { error?: Error; sent: string[] } = { sent: [] }

    const outcome = await outcomeOf(
      scope.transaction(async () => {
        db.on('query', ({ sql }: { sql: string }) => seen.sent.push(sql))
        seen.error = await rejectionOf(scope.lock(NAME, { waitMs: 0 }))
        db.removeAllListeners('query')
      })
    )

    expect(seen.error?.message).toMatch(/PostgreSQL and SQL Server/)
    expect(seen.sent).toEqual([])
    expect(outcome).toBe('TransactionRolledBackError')
  })
})

function useLedger(open: () => Promise<ILockLedger>): () => ILockLedger {
  let ledger: ILockLedger

  beforeAll(async () => {
    ledger = await open()
  })

  afterAll(async () => {
    await ledger.close()
  })

  beforeEach(async () => {
    await ledger.seed()
  })

  return () => ledger
}

async function lockOnce(ledger: ILockLedger, name: string, waitMs = 0, mode?: TLockMode): Promise<string> {
  return outcomeOf(ledger.scope.transaction(() => ledger.scope.lock(name, { waitMs, mode })))
}

async function insertThenCatchLockError(ledger: ILockLedger, lock: () => Promise<void>): Promise<{ caught: Error; transaction: Error }> {
  const seen: { caught?: Error } = {}
  const transaction = await rejectionOf(
    ledger.scope.transaction(async () => {
      await ledger.insert('o1')
      seen.caught = await rejectionOf(lock())
    })
  )
  return { caught: seen.caught as Error, transaction }
}

async function expectNothingCommitted(ledger: ILockLedger, seen: { caught: Error; transaction: Error }): Promise<void> {
  expect(seen.transaction).toBeInstanceOf(TransactionRolledBackError)
  expect(seen.transaction.cause).toBe(seen.caught)
  expect(await ledger.codes()).toEqual([])
}

async function readAfterWaiting(ledger: ILockLedger, database: TDatabase, isolationLevel?: 'repeatable read' | 'serializable'): Promise<string[]> {
  const held = await openTransaction(ledger, async () => {
    await ledger.scope.lock(NAME, { waitMs: 0 })
    await ledger.insert('o1')
  })
  const waiting = ledger.scope.transaction(
    async () => {
      await ledger.scope.lock(NAME, { waitMs: 5000 })
      return ledger.codes()
    },
    isolationLevel ? { isolationLevel } : undefined
  )
  try {
    await untilSomeoneWaits(ledger, database)
  } finally {
    await held.commit()
  }
  return waiting
}

function lockSuite(engine: TEngine, database: TDatabase): void {
  const ledgerOf = useLedger(() => openLockLedger(engine, database))

  it('a second transaction waits for the lock, then sees the row the first one committed', async () => {
    expect(await readAfterWaiting(ledgerOf(), database)).toEqual(['o1'])
  })

  it('a busy lock with waitMs 0 is refused at once, with waitMs 200 after about 200 ms', async () => {
    const ledger = ledgerOf()

    await whileHeld(ledger, NAME, async () => {
      expect(await settledWithin(1000, lockOnce(ledger, NAME))).toBe('LockNotGrantedError')

      const startedAt = performance.now()
      expect(await settledWithin(2000, lockOnce(ledger, NAME, 200))).toBe('LockNotGrantedError')
      expect(performance.now() - startedAt).toBeGreaterThan(180)
    })
  })

  it.each(refusals)('a refusal %s names the lock and the reason; caught inside the callback, it still lets nothing commit', async (_name, waitMs) => {
    const ledger = ledgerOf()

    const seen = await whileHeld(ledger, NAME, () => insertThenCatchLockError(ledger, () => ledger.scope.lock(NAME, { waitMs })))

    expect(seen.caught).toBeInstanceOf(LockNotGrantedError)
    expect(seen.caught).toMatchObject({ lockName: NAME, reason: 'timeout' })
    await expectNothingCommitted(ledger, seen)
  })

  it.each(refusals)('a refusal %s in a nested transaction, caught outside it, lets the outer one go on and commit', async (_name, waitMs) => {
    const ledger = ledgerOf()

    const refusedStep = async (): Promise<void> => {
      await ledger.insert('o2')
      await ledger.scope.lock(NAME, { waitMs })
    }

    await whileHeld(ledger, NAME, () =>
      ledger.scope.transaction(async () => {
        await ledger.insert('o1')
        await caught(ledger.scope.transaction(refusedStep))
        await ledger.insert('o3')
      })
    )

    expect(await ledger.codes()).toEqual(['o1', 'o3'])
  })

  it('the lock is free again after a commit and after a rollback', async () => {
    const ledger = ledgerOf()

    const first = await holdLock(ledger, NAME)
    expect(await lockOnce(ledger, NAME)).toBe('LockNotGrantedError')
    await first.commit()
    expect(await lockOnce(ledger, NAME)).toBe('ok')

    const second = await holdLock(ledger, NAME)
    expect(await lockOnce(ledger, NAME)).toBe('LockNotGrantedError')
    await second.rollback()
    expect(await lockOnce(ledger, NAME)).toBe('ok')
  })

  it('a lock taken in a nested transaction stays held after the nested commit and is released by the nested rollback', async () => {
    const ledger = ledgerOf()
    const outer = await openTransaction(ledger, async () => {
      await ledger.scope.transaction(() => ledger.scope.lock('kept', { waitMs: 0 }))
      await caught(
        ledger.scope.transaction(async () => {
          await ledger.scope.lock('dropped', { waitMs: 0 })
          throw new Error('undone')
        })
      )
    })

    const afterNestedCommit = await lockOnce(ledger, 'kept')
    const afterNestedRollback = await lockOnce(ledger, 'dropped')
    await outer.commit()

    expect(afterNestedCommit).toBe('LockNotGrantedError')
    expect(afterNestedRollback).toBe('ok')
  })

  it('two transactions hold the lock as shared at the same time', async () => {
    const ledger = ledgerOf()

    const outcome = await whileHeld(ledger, NAME, () => lockOnce(ledger, NAME, 0, 'shared'), 'shared')

    expect(outcome).toBe('ok')
  })

  it.each<[TLockMode, TLockMode]>([
    ['exclusive', 'shared'],
    ['shared', 'exclusive'],
  ])('a request with mode %s is refused while the lock is held as %s, at once and after a wait', async (askedAs, heldAs) => {
    const ledger = ledgerOf()

    const outcomes = await whileHeld(
      ledger,
      NAME,
      async () => [await lockOnce(ledger, NAME, 0, askedAs), await settledWithin(2000, lockOnce(ledger, NAME, 100, askedAs))],
      heldAs
    )

    expect(outcomes).toEqual(['LockNotGrantedError', 'LockNotGrantedError'])
  })

  it('a shared request waits for the exclusive holder, and then others can share the lock with it', async () => {
    const ledger = ledgerOf()
    const held = await holdLock(ledger, NAME)
    const waiting = openTransaction(ledger, () => ledger.scope.lock(NAME, { waitMs: 5000, mode: 'shared' }))
    try {
      await untilSomeoneWaits(ledger, database)
    } finally {
      await held.commit()
    }
    const reader = await waiting

    const shared = await lockOnce(ledger, NAME, 0, 'shared')
    const exclusive = await lockOnce(ledger, NAME)
    await reader.commit()

    expect([shared, exclusive]).toEqual(['ok', 'LockNotGrantedError'])
  })

  it('an unknown mode is refused and nothing can commit', async () => {
    const ledger = ledgerOf()

    const seen = await insertThenCatchLockError(ledger, () => ledger.scope.lock(NAME, { waitMs: 0, mode: 'update' as 'shared' }))

    expect(seen.caught.message).toMatch(/mode must be "exclusive" or "shared"/)
    await expectNothingCommitted(ledger, seen)
  })

  it('outside a transaction the call is refused and sends nothing', async () => {
    const ledger = ledgerOf()

    const error = await rejectionOf(ledger.scope.lock(NAME, { waitMs: 0 }))

    expect(error.message).toMatch(/needs an open transaction/)
    expect(error).not.toBeInstanceOf(LockNotGrantedError)
    expect(ledger.sentSql()).toEqual([])
  })

  it('in a transaction that is already rollback-only the call throws TransactionRolledBackError and sends nothing', async () => {
    const ledger = ledgerOf()
    const seen: { error?: Error; before?: string[]; after?: string[] } = {}

    await caught(
      ledger.scope.transaction(async () => {
        await caught(ledger.insert('dup'))
        seen.before = ledger.sentSql()
        seen.error = await rejectionOf(ledger.scope.lock(NAME, { waitMs: 0 }))
        seen.after = ledger.sentSql()
      })
    )

    expect(seen.error).toBeInstanceOf(TransactionRolledBackError)
    expect(seen.after).toEqual(seen.before)
  })

  it('the name of the lock is not part of the SQL text, neither when the lock is free nor when a wait runs out', async () => {
    const ledger = ledgerOf()
    const name = 'user_roles:ann@example.com'

    await whileHeld(ledger, name, () => lockOnce(ledger, name, 100))

    const sent = ledger.sentSql()
    expect(sent.filter((text) => /sp_getapplock|advisory_xact_lock/.test(text)).length).toBeGreaterThan(1)
    expect(sent.filter((text) => text.includes(name))).toEqual([])
  })

  async function outcomesOfLockAfterStoppedStream(value: string, stop: (rows: Readable) => Promise<unknown> = firstRowOf): Promise<string[]> {
    const lockOutcomes: string[] = []
    await ledgerOf().withRowsView(value, (ledger, stream) => {
      const transaction = ledger.scope.transaction(async () => {
        await stop(stream())
        lockOutcomes.push(await outcomeOf(ledger.scope.lock(NAME, { waitMs: 0 })))
      })
      return settledWithin(5000, caught(transaction))
    })
    return lockOutcomes
  }

  it('the call waits for a stream that was stopped early: when rows it had asked for fail, the lock is not taken', async () => {
    const failsLateInSecondRow = 'length(pg_sleep(0.05)::text) + 1 / (n - 2)'
    const value = database === 'postgresql' ? failsLateInSecondRow : failingRowOn(database).value
    const failsBeforeFirstRow = engine === 'MikroORM' && database === 'mssql'

    const lockOutcomes = await outcomesOfLockAfterStoppedStream(value, async (rows) => {
      await askForSecondRow(rows)
      rows.destroy()
    })

    expect(lockOutcomes).toEqual(failsBeforeFirstRow ? [] : ['TransactionRolledBackError'])
  })

  it('the call takes the lock after a stream that was stopped early and whose rows did not fail', async () => {
    expect(await outcomesOfLockAfterStoppedStream(noFailingRow)).toEqual(['ok'])
  })

  it.runIf(database === 'postgresql')('the call takes the lock when a row would have failed that the stopped stream never asked for', async () => {
    expect(await outcomesOfLockAfterStoppedStream(failingRowOn(database).value)).toEqual(['ok'])
  })

  it('the same name taken twice in one transaction succeeds', async () => {
    const ledger = ledgerOf()

    await ledger.scope.transaction(async () => {
      await ledger.scope.lock(NAME, { waitMs: 0 })
      await ledger.scope.lock(NAME, { waitMs: 0 })
      await ledger.insert('o1')
    })

    expect(await ledger.codes()).toEqual(['o1'])
  })

  it.each([-1, 1.5, NaN, Infinity, 2_147_483_648])('waitMs %s is refused and nothing can commit', async (waitMs) => {
    const ledger = ledgerOf()

    const seen = await insertThenCatchLockError(ledger, () => ledger.scope.lock(NAME, { waitMs }))

    expect(seen.caught.message).toMatch(/waitMs must be an integer from 0 to 2147483647/)
    await expectNothingCommitted(ledger, seen)
  })

  it.each([
    ['an empty name', ''],
    ['a name of 256 characters', 'x'.repeat(256)],
  ])('%s is refused and nothing can commit', async (_name, name) => {
    const ledger = ledgerOf()

    const seen = await insertThenCatchLockError(ledger, () => ledger.scope.lock(name, { waitMs: 0 }))

    expect(seen.caught.message).toMatch(/1 to 255 characters/)
    await expectNothingCommitted(ledger, seen)
  })

  it('a name of 255 characters is used whole, and the longest waitMs is accepted', async () => {
    const ledger = ledgerOf()
    const start = 'x'.repeat(254)

    await whileHeld(ledger, `${start}a`, async () => {
      expect(await lockOnce(ledger, `${start}a`)).toBe('LockNotGrantedError')
      expect(await lockOnce(ledger, `${start}b`, 2_147_483_647)).toBe('ok')
    })
  })

  it('two transactions that lock two names in opposite orders: one gets the deadlock and commits nothing, the other commits', async () => {
    const ledger = ledgerOf()
    const bothHold = meetingOf(2)
    const errors: Error[] = []

    const lockBoth = (code: string, first: string, second: string): Promise<void> =>
      ledger.scope.transaction(async () => {
        await ledger.insert(code)
        await ledger.scope.lock(first, { waitMs: 0 })
        await bothHold()
        await ledger.scope.lock(second, { waitMs: 10_000 }).catch((error: Error) => errors.push(error))
      })
    const outcomes = await Promise.all([outcomeOf(lockBoth('o1', 'a', 'b')), outcomeOf(lockBoth('o2', 'b', 'a'))])

    expect(errors).toHaveLength(1)
    if (database === 'mssql') {
      expect(errors[0]).toBeInstanceOf(LockNotGrantedError)
      expect(errors[0]).toMatchObject({ reason: 'deadlock' })
    } else {
      expect(errors[0]).not.toBeInstanceOf(LockNotGrantedError)
      expect(errors[0]).toMatchObject({ code: '40P01' })
    }
    const [committed, refused] = outcomes[0] === 'ok' ? ['o1', outcomes[1]] : ['o2', outcomes[0]]
    expect(refused).toBe('TransactionRolledBackError')
    expect(await ledger.codes()).toEqual([committed])
  }, 15_000)
}

function postgresLockSuite(engine: TEngine): void {
  const ledgerOf = useLedger(() => openLockLedger(engine, 'postgresql'))

  function lockTimeoutIn(ledger: ILockLedger): Promise<unknown> {
    return ledger.execute("select current_setting('lock_timeout') as value").then((rows) => rows[0].value)
  }

  it.each(['repeatable read', 'serializable'] as const)('in %s the call is refused and nothing can commit', async (isolationLevel) => {
    const ledger = ledgerOf()
    const seen: { caught?: Error } = {}

    const transaction = await rejectionOf(
      ledger.scope.transaction(
        async () => {
          await ledger.insert('o1')
          seen.caught = await rejectionOf(ledger.scope.lock(NAME, { waitMs: 0 }))
        },
        { isolationLevel }
      )
    )

    expect(seen.caught?.message).toContain(isolationLevel)
    expect(seen.caught).not.toBeInstanceOf(LockNotGrantedError)
    await expectNothingCommitted(ledger, { caught: seen.caught as Error, transaction })
  })

  it('lock_timeout is the same before and after a call that had to wait', async () => {
    const ledger = ledgerOf()

    const after = await whileHeld(ledger, NAME, async (held) => {
      const waiting = ledger.scope.transaction(async () => {
        await ledger.execute("set local lock_timeout = '7s'")
        await ledger.scope.lock(NAME, { waitMs: 5000 })
        return lockTimeoutIn(ledger)
      })
      await untilSomeoneWaits(ledger, 'postgresql')
      await held.commit()
      return waiting
    })

    expect(after).toBe('7s')
  })

  it('lock_timeout is the same after a refusal in a nested transaction', async () => {
    const ledger = ledgerOf()

    const after = await whileHeld(ledger, NAME, () =>
      ledger.scope.transaction(async () => {
        await ledger.execute("set local lock_timeout = '7s'")
        await caught(ledger.scope.transaction(() => ledger.scope.lock(NAME, { waitMs: 100 })))
        return lockTimeoutIn(ledger)
      })
    )

    expect(after).toBe('7s')
  })

  it('a wait that ran out keeps the database error as cause, a refusal at once has none', async () => {
    const ledger = ledgerOf()

    await whileHeld(ledger, NAME, async () => {
      const afterWait = await rejectionOf(ledger.scope.transaction(() => ledger.scope.lock(NAME, { waitMs: 50 })))
      const atOnce = await rejectionOf(ledger.scope.transaction(() => ledger.scope.lock(NAME, { waitMs: 0 })))

      expect(afterWait.cause).toMatchObject({ code: '55P03' })
      expect(atOnce).toBeInstanceOf(LockNotGrantedError)
      expect(atOnce).not.toHaveProperty('cause')
    })
  })

  it('another database error during the wait reaches the caller unchanged and lets nothing commit', async () => {
    const ledger = ledgerOf()

    const seen = await whileHeld(ledger, NAME, () =>
      insertThenCatchLockError(ledger, async () => {
        await ledger.execute("set local statement_timeout = '200ms'")
        await ledger.scope.lock(NAME, { waitMs: 5000 })
      })
    )

    expect(seen.caught).not.toBeInstanceOf(LockNotGrantedError)
    expect(seen.caught).toMatchObject({ code: '57014' })
    await expectNothingCommitted(ledger, seen)
  })
}

function sqlServerLockSuite(engine: TEngine): void {
  const ledgerOf = useLedger(() => openLockLedger(engine, 'mssql'))

  it.each(['repeatable read', 'serializable'] as const)(
    'in %s the call waits for the lock, and the read after it sees the row the holder committed',
    async (isolationLevel) => {
      expect(await readAfterWaiting(ledgerOf(), 'mssql', isolationLevel)).toEqual(['o1'])
    }
  )

  it('a driver timeout during the wait reaches the caller unchanged and lets nothing commit', async () => {
    const ledger = ledgerOf()
    const impatient = await connectImpatientLockLedger(engine, 500)

    try {
      const seen = await whileHeld(ledger, NAME, () => insertThenCatchLockError(impatient, () => impatient.scope.lock(NAME, { waitMs: 10_000 })))

      expect(seen.caught).not.toBeInstanceOf(LockNotGrantedError)
      expect(seen.caught).toMatchObject({ code: 'ETIMEOUT' })
      await expectNothingCommitted(ledger, seen)
    } finally {
      await impatient.disconnect()
    }
  })
}

function acrossEnginesSuite(database: TDatabase): void {
  const mikroOf = useLedger(() => openLockLedger('MikroORM', database))
  const knexOf = useLedger(() => openLockLedger('Knex', database))

  it.each([
    ['plain', 'orders:42', 'orders:43'],
    ['non-Latin', 'замок', 'ключи'],
    ['quoted', "it's \\? a ?", "it's \\? b ?"],
    ['space-ended', 'orders:42 ', 'orders:42'],
    ['lower-case', 'orders:42', 'ORDERS:42'],
  ])('a %s name is the same lock in both engines, and another name is another lock', async (_name, name, other) => {
    await whileHeld(mikroOf(), name, async () => {
      expect(await lockOnce(knexOf(), name)).toBe('LockNotGrantedError')
      expect(await lockOnce(knexOf(), other)).toBe('ok')
      expect(await lockOnce(mikroOf(), other)).toBe('ok')
    })
  })
}
