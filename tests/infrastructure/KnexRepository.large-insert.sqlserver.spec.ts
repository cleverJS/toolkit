import { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, IRepositoryHooks, TransactionRolledBackError } from '../../src'
import { KnexConnectionScope, KnexRepository } from '../../src/knex'

import { caught, isSqlServerConfigured, numberedItems, outcomeOf, rejectionOf, settledWithin, sleep } from './support/calls'
import {
  closeKnexLedger,
  committedCodes,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  lockParentsTable,
  openKnexLedger,
  rowsInTransaction,
  seedKnexLedger,
  TNewKnexItem,
} from './support/knexLedger'
import { emptySharedQueueOfKnex } from './support/mssqlSessions'

const CLOSE_MS = 1500
const TEST_MS = 20_000

interface ISentInsert {
  rows: number
  transaction: string | undefined
}

class CountingMapper extends IdentityMapper<IKnexItem> {
  public mapped = 0

  public override toEntity(data: IKnexItem): IKnexItem {
    this.mapped += 1
    return super.toEntity(data)
  }
}

function fullRows(count: number): TNewKnexItem[] {
  return numberedItems('r', count).map((row, qty) => ({ ...row, qty, parent_id: 1 }))
}

function withLast(rows: TNewKnexItem[], last: Record<string, unknown>): TNewKnexItem[] {
  return [...rows.slice(0, -1), { ...rows[rows.length - 1], ...last }]
}

function itemsOver(
  scope: KnexConnectionScope,
  ledger: IKnexLedger,
  mapper = new IdentityMapper<IKnexItem>(),
  hooks?: IRepositoryHooks<IKnexItem>
): KnexRepository<IKnexItem, IKnexItem, 'id'> {
  return new KnexRepository<IKnexItem, IKnexItem, 'id'>(scope, mapper, {
    table: 'kro_items',
    primary: ['id'],
    conditionRegistry: ledger.conditionRegistry,
    hooks,
  })
}

async function outcomeBesideWaitingRequest(ledger: IKnexLedger, rows: TNewKnexItem[], end: 'commit' | 'rollback'): Promise<string> {
  const { requestQueue } = ledger.db.client as { requestQueue: unknown[] }
  const parents = await lockParentsTable(ledger)
  const other = await ledger.db.transaction()
  const running = Promise.resolve(other('kro_parents').select('*'))
  const waiting = Promise.resolve(other.raw("waitfor delay '00:00:00.5'; insert into kro_items (code) values ('other')"))
  await vi.waitFor(() => expect(requestQueue).toHaveLength(1))
  const [request] = requestQueue

  const outcome = outcomeOf(ledger.items.insertMany(rows))
  await Promise.race([outcome, untilGone(requestQueue, request)])
  await parents.release()
  await Promise.all([running, waiting])
  await outcome
  await other[end]()
  return outcome
}

async function untilGone(requests: unknown[], request: unknown): Promise<void> {
  while (requests.includes(request)) {
    await sleep(1)
  }
}

describe.skipIf(!isSqlServerConfigured())('KnexRepository.insertMany of many rows on SQL Server', () => {
  let ledger: IKnexLedger
  const inserts: ISentInsert[] = []

  beforeAll(async () => {
    ledger = await openKnexLedger('mssql')
    ledger.db.on('query', ({ sql, __knexTxId }: { sql: string; __knexTxId?: string }) => {
      if (sql.startsWith('insert')) {
        inserts.push({ rows: sql.split('), (').length, transaction: __knexTxId })
      }
    })
  })

  afterAll(async () => {
    await closeKnexLedger(ledger)
  })

  beforeEach(async () => {
    await seedKnexLedger(ledger)
    inserts.length = 0
  })

  it.each([
    ['700 rows of three columns, 2100 values', fullRows(700)],
    ['1001 rows of one column', numberedItems('r', 1001)],
    ['2500 rows of three columns', fullRows(2500)],
  ])('%s: all are saved and come back in input order', async (_name, rows) => {
    const returned = await ledger.items.insertMany<IKnexItem[]>(rows)

    expect(returned.map(({ code }) => code)).toEqual(rows.map(({ code }) => code))
    expect(returned[0]).toMatchObject(rows[0])
    expect(returned.every(({ id }) => Number.isInteger(id))).toBe(true)
    expect(await committedCodes(ledger)).toHaveLength(rows.length)
  })

  it('the placeholders of a raw value count: 800 rows of two columns with 3200 values go in parts', async () => {
    const rows = numberedItems('r', 800).map((row, n) => ({ ...row, qty: ledger.db.raw('? + ? + ?', [n, 1, 1]) as unknown as number }))

    const returned = await ledger.items.insertMany<IKnexItem[]>(rows)

    expect(inserts.length).toBeGreaterThan(1)
    expect(returned.map(({ qty }) => qty)).toEqual(rows.map((_row, n) => n + 2))
  })

  it.each([
    ['699 rows of three columns', fullRows(699), 699],
    ['1000 rows of two columns', numberedItems('r', 1000).map((row, qty) => ({ ...row, qty })), 1000],
    [
      '1000 rows of which two of the three columns are undefined',
      numberedItems('r', 1000).map((row) => ({ ...row, qty: undefined, parent_id: undefined })),
      1000,
    ],
  ])('%s fit: they are sent as one statement without a transaction', async (_name, rows, sentRows) => {
    await ledger.items.insertMany(rows)

    expect(inserts).toEqual([{ rows: sentRows, transaction: undefined }])
    expect(await committedCodes(ledger)).toHaveLength(rows.length)
  })

  it.each([
    ['a duplicate', { code: 'dup' }, 2601],
    ['a value the server cannot convert, which ends the transaction', { qty: 'abc' }, 245],
  ])('outside a transaction, %s in the last part: the caller gets the driver error and no row is kept', async (_name, last, number) => {
    const error = await rejectionOf(ledger.items.insertMany(withLast(fullRows(1500), last)))

    expect(error).toMatchObject({ code: 'EREQUEST', number })
    expect(inserts.length).toBeGreaterThan(1)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('outside a transaction the parts work on a pool of one connection', async () => {
    const single = connectKnexLedger('mssql', {}, 1)
    try {
      await single.items.insertMany(fullRows(1500))
      expect(await committedCodes(single)).toHaveLength(1500)
    } finally {
      await single.db.destroy()
    }
  })

  it.each([
    ['all are saved', numberedItems('r', 2500), 'rollback', { outcome: 'ok', own: 2500, other: 0 }],
    ['none is saved when the last part fails', withLast(numberedItems('r', 2500), { code: 'dup' }), 'commit', { outcome: 'Error', own: 0, other: 1 }],
  ] as const)(
    "outside a transaction, while a request of another transaction waits in Knex's shared list: %s, and the other transaction keeps its row to itself",
    async (_name, rows, end, expected) => {
      const beside = connectKnexLedger('mssql', {}, 3)
      const seen: { outcome?: string } = {}
      try {
        seen.outcome = await outcomeBesideWaitingRequest(beside, [...rows], end)
      } finally {
        emptySharedQueueOfKnex(beside)
        await caught(settledWithin(CLOSE_MS, beside.db.destroy()))
      }

      const codes = await committedCodes(ledger)
      const own = codes.filter((code) => code !== 'other').length
      expect({ outcome: seen.outcome, own, other: codes.length - own }).toEqual(expected)
    },
    TEST_MS
  )

  it('inside scope.transaction() the parts belong to that transaction and open no savepoint', async () => {
    const undone = new Error('undone')
    const seen: { rows?: number } = {}

    const error = await rejectionOf(
      ledger.scope.transaction(async () => {
        await ledger.items.insertMany(fullRows(1500))
        seen.rows = await rowsInTransaction(ledger)
        throw undone
      })
    )

    expect(error).toBe(undone)
    expect(seen.rows).toBe(1501)
    expect(new Set(inserts.map(({ transaction }) => transaction)).size).toBe(1)
    expect(ledger.sent.filter(({ sql }) => /transaction/i.test(sql))).toEqual([])
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('inside scope.transaction() an error in the last part, caught by the code, makes the transaction rollback-only', async () => {
    const seen: { caught?: Error } = {}

    const error = await rejectionOf(
      ledger.scope.transaction(async () => {
        await ledger.items.insert({ code: 'header' })
        seen.caught = await rejectionOf(ledger.items.insertMany(withLast(fullRows(1500), { code: 'dup' })))
      })
    )

    expect(seen.caught).toMatchObject({ code: 'EREQUEST', number: 2601 })
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(seen.caught)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('in a transaction that is already rollback-only no part is sent', async () => {
    const seen: { refused?: Error } = {}

    await caught(
      ledger.scope.transaction(async () => {
        await caught(ledger.items.insert({ code: 'dup' }))
        inserts.length = 0
        seen.refused = await rejectionOf(ledger.items.insertMany(fullRows(1500)))
      })
    )

    expect(seen.refused).toBeInstanceOf(TransactionRolledBackError)
    expect(inserts).toEqual([])
  })

  it('in a knex transaction the caller opened itself, a failed insert keeps none of its rows and the transaction can go on', async () => {
    await ledger.db.transaction(async (transaction: Knex.Transaction) => {
      const items = itemsOver(new KnexConnectionScope(transaction), ledger)
      await items.insert({ code: 'before' })
      await caught(items.insertMany(withLast(fullRows(1500), { code: 'dup' })))
      await items.insert({ code: 'later' })
    })

    expect(await committedCodes(ledger)).toEqual(['before', 'later'])
  })

  it('the hook and the mapper run once per row', async () => {
    const mapper = new CountingMapper()
    let hooked = 0
    const beforeInsert = (data: IKnexItem): IKnexItem => {
      hooked += 1
      return { ...data, qty: hooked }
    }

    await itemsOver(ledger.scope, ledger, mapper, { beforeInsert }).insertMany(fullRows(1500))

    expect({ hooked, mapped: mapper.mapped }).toEqual({ hooked: 1500, mapped: 1500 })
    expect(await committedCodes(ledger)).toHaveLength(1500)
  })
})
