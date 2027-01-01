import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IConnectionScope, IRepository, isLockTimeout, ITransactionLock, TransactionRolledBackError } from '../../src'

import { caught, isSqlServerConfigured, rejectionOf, settledWithin, sleep, where } from './support/calls'
import { closeKnexLedger, connectKnexLedger, openKnexLedger, seedKnexLedger } from './support/knexLedger'
import { closeLedger, connectLedger, openLedger, seedLedger } from './support/ledger'
import { holdLock, openTransaction } from './support/lockLedger'

const LIMIT_MS = 300
const LONGER_THAN_THE_LIMIT_MS = 700
const HANG_MS = 5_000
const LOCK = 'lock-timeout-doc'

interface IRow {
  id: number
  code: string
  qty?: number | null
}

interface IService {
  scope: IConnectionScope & ITransactionLock
  items: IRepository<IRow, 'id'>
}

interface ISetup {
  patient: IService
  impatient: IService
  liftTheLimit: () => Promise<void>
  seed: () => Promise<void>
  close: () => Promise<void>
}

const LIFT = 'set local lock_timeout = 0'

async function knexSetup(): Promise<ISetup> {
  const patient = await openKnexLedger('postgresql')
  const impatient = connectKnexLedger('postgresql', {}, 1, { options: `-c lock_timeout=${LIMIT_MS}` })
  return {
    patient,
    impatient,
    liftTheLimit: async () => {
      await impatient.scope.getConnection().raw(LIFT)
    },
    seed: () => seedKnexLedger(patient),
    close: async () => {
      await impatient.db.destroy()
      await closeKnexLedger(patient)
    },
  }
}

async function mikroSetup(): Promise<ISetup> {
  const patient = await openLedger('postgresql')
  const impatient = await connectLedger('postgresql', { lock_timeout: LIMIT_MS }, [], 1)
  return {
    patient,
    impatient,
    liftTheLimit: async () => {
      const em = impatient.scope.getConnection()
      await em.getConnection().execute(LIFT, [], 'run', em.getTransactionContext<object>())
    },
    seed: () => seedLedger(patient),
    close: async () => {
      await impatient.orm.close(true)
      await closeLedger(patient)
    },
  }
}

describe.each([
  ['Knex', knexSetup],
  ['MikroORM', mikroSetup],
])('lock_timeout of the connection to PostgreSQL through %s', (_library, open) => {
  let setup: ISetup

  beforeAll(async () => {
    setup = await open()
  })

  afterAll(() => setup.close())

  beforeEach(() => setup.seed())

  const change = ({ items }: IService, qty: number): Promise<unknown> => items.updateOne(where({ code: 'dup' }), { qty })
  const holdTheRow = () => openTransaction(setup.patient, () => change(setup.patient, 1))

  it('ends the wait for a row, with and without a transaction', async () => {
    const { impatient } = setup
    const row = await holdTheRow()
    const errorOf = (pending: Promise<unknown>): Promise<Error> => rejectionOf(settledWithin(HANG_MS, pending))

    const errors = [
      await errorOf(change(impatient, 2)),
      await errorOf(impatient.scope.transaction(() => change(impatient, 2))),
      await errorOf(impatient.scope.transaction(() => caught(change(impatient, 2)))),
    ]
    await row.commit()

    expect(errors.map(isLockTimeout)).toEqual([true, true, true])
    expect(errors[2]).toBeInstanceOf(TransactionRolledBackError)
  })

  it('does not shorten the waitMs of a named lock, and holds again after it', async () => {
    const { patient, impatient } = setup
    const row = await holdTheRow()
    const lock = await holdLock(patient, LOCK)
    let granted = false

    const waiting = rejectionOf(
      impatient.scope.transaction(async () => {
        await impatient.scope.lock(LOCK, { waitMs: HANG_MS })
        granted = true
        await change(impatient, 2)
      })
    )
    await sleep(LONGER_THAN_THE_LIMIT_MS)
    await lock.commit()
    const error = await settledWithin(HANG_MS, waiting)
    await row.commit()

    expect({ granted, timeout: isLockTimeout(error) }).toEqual({ granted: true, timeout: true })
  })

  it('can be lifted for one transaction', async () => {
    const { impatient } = setup
    const row = await holdTheRow()

    const waiting = impatient.scope.transaction(async () => {
      await setup.liftTheLimit()
      return change(impatient, 2)
    })
    waiting.catch(() => undefined)
    await sleep(LONGER_THAN_THE_LIMIT_MS)
    await row.commit()

    expect(await settledWithin(HANG_MS, waiting)).toMatchObject({ qty: 2 })
  })
})

describe.skipIf(!isSqlServerConfigured())('set lock_timeout on SQL Server', () => {
  it('lasts only for the query that sends it', async () => {
    const ledger = await openKnexLedger('mssql')
    try {
      const inside = await ledger.scope.transaction(async () => {
        await ledger.scope.getConnection().raw(`set lock_timeout ${LIMIT_MS}`)
        return ledger.scope.getConnection().raw<{ value: number }[]>('select @@lock_timeout as value')
      })

      expect(inside).toEqual([{ value: -1 }])
    } finally {
      await closeKnexLedger(ledger)
    }
  })
})
