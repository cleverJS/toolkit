import { Knex } from 'knex'
import { once } from 'node:events'
import { PassThrough, Readable } from 'stream'
import { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, LockNotGrantedError } from '../../src'
import { FallbackBulkInsertStrategy, KnexRepository } from '../../src/knex'

import {
  caught,
  createRowsViewSql,
  drain,
  firstRowOf,
  isSqlServerConfigured,
  itemsStream,
  noFailingRow,
  numberedItems,
  outcomeOf,
  rejectionOf,
  settledWithin,
} from './support/calls'
import {
  closeKnexLedger,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  itemsThrough,
  IViewRow,
  openKnexLedger,
  rowsInTransaction,
  seedKnexLedger,
} from './support/knexLedger'
import { emptySharedQueueOfKnex, savedCodesOnceClosed, untilRuns } from './support/mssqlSessions'
import { openTediousConnection } from './support/tediousConnection'

const ANSWER_MS = 3000
const TEST_MS = 20_000
const MANY_ROWS = 100_000
const MANY_ROWS_VIEW = 'kro_many_rows'

interface IKnexPrototype {
  requestQueue?: unknown[]
  _query?: unknown
  _stream?: unknown
}

class OtherQueries {
  readonly #db = connectKnexLedger('mssql', {}, 3).db
  #stopped = false
  readonly #finished = Promise.all([this.#run(), this.#run(), this.#run()])

  public async stop(): Promise<void> {
    this.#stopped = true
    await caught(settledWithin(ANSWER_MS, this.#finished))
    await caught(settledWithin(ANSWER_MS, this.#db.destroy()))
  }

  async #run(): Promise<void> {
    while (!this.#stopped) {
      await caught(Promise.resolve(this.#db.raw('select 1 as other')))
    }
  }
}

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope on SQL Server while other queries of the process run', () => {
  let admin: IKnexLedger
  let observer: Connection
  let ledger: IKnexLedger
  let program: string
  let connected = 0
  let others: OtherQueries

  beforeAll(async () => {
    admin = await openKnexLedger('mssql')
    await admin.db.raw(`drop view if exists ${MANY_ROWS_VIEW}`)
    await admin.db.raw(createRowsViewSql('mssql', MANY_ROWS_VIEW, noFailingRow, MANY_ROWS))
    observer = await openTediousConnection()
  })

  afterAll(async () => {
    observer.close()
    await admin.db.raw(`drop view if exists ${MANY_ROWS_VIEW}`)
    await closeKnexLedger(admin)
  })

  beforeEach(async () => {
    await seedKnexLedger(admin)
    program = `parallel-requests-${process.pid}-${++connected}`
    ledger = connectKnexLedger('mssql', { appName: program }, 1)
    others = new OtherQueries()
  })

  afterEach(async () => {
    await others.stop()
    await savedCodes()
    emptySharedQueueOfKnex(ledger)
  })

  function savedCodes(): Promise<unknown[]> {
    return savedCodesOnceClosed(observer, ledger, program)
  }

  function connection(): Knex {
    return ledger.scope.getConnection()
  }

  async function rawInsert(code: string, on = connection()): Promise<void> {
    await on.raw('insert into kro_items (code) values (?)', [code])
  }

  function insertAll(prefix: string, count: number): Promise<unknown> {
    return Promise.all(numberedItems(prefix, count).map((item) => ledger.items.insert(item)))
  }

  async function whileReading(rows: Readable, work: () => Promise<unknown>): Promise<void> {
    await once(rows, 'readable')
    await work()
    expect(await drain(rows)).toHaveLength(MANY_ROWS)
  }

  function manyRows(): Readable {
    return connection()(MANY_ROWS_VIEW).select('*').stream()
  }

  function manyRowsOfRepository(): Readable {
    return new KnexRepository<IViewRow, IViewRow, 'id'>(ledger.scope, new IdentityMapper<IViewRow>(), {
      table: MANY_ROWS_VIEW,
      primary: ['id'],
      conditionRegistry: ledger.conditionRegistry,
    }).stream({})
  }

  async function whileBulkLoading(count: number, work: () => Promise<unknown>): Promise<void> {
    const input = new PassThrough({ objectMode: true }) as PassThrough & AsyncIterable<IKnexItem>
    numberedItems('b', count).forEach((row) => input.write(row))
    const load = ledger.items.bulkInsert(input)
    await untilRuns(observer, program, 'INSERT', 'BULK INSERT')
    const during = work()
    setImmediate(() => input.end())
    await Promise.all([load, during])
  }

  async function nestedNextToOuter(): Promise<void> {
    let opened: () => void = () => undefined
    const isOpen = new Promise<void>((resolve) => {
      opened = resolve
    })
    const nested = ledger.scope.transaction(() => {
      opened()
      return insertAll('n', 3)
    })
    await Promise.all([nested, isOpen.then(() => insertAll('o', 3))])
  }

  const works: [string, number, () => Promise<unknown>][] = [
    ['insert() five times in parallel', 5, () => insertAll('p', 5)],
    ['five raw inserts in parallel', 5, () => Promise.all(numberedItems('p', 5).map(({ code }) => rawInsert(code)))],
    ['a raw insert behind one that fails', 1, () => Promise.all([caught(rawInsert('dup')), rawInsert('behind')])],
    ['a raw insert while a raw stream is read', 1, () => whileReading(manyRows(), () => rawInsert('during'))],
    ['insert() while a raw stream is read', 1, () => whileReading(manyRows(), () => insertAll('during', 1))],
    ['insert() while a stream() is read', 1, () => whileReading(manyRowsOfRepository(), () => insertAll('during', 1))],
    ['insert() while bulkInsert() loads rows', 2001, () => whileBulkLoading(2000, () => insertAll('during', 1))],
    [
      'insert() after two stream() calls that were open at once',
      1,
      async () => {
        const rows = await Promise.all([drain(ledger.items.stream({})), drain(ledger.items.stream({}))])
        expect(rows.map(({ length }) => length)).toEqual([1, 1])
        await insertAll('after', 1)
      },
    ],
    [
      'bulkInsert() with INSERT statements next to insert()',
      51,
      () =>
        Promise.all([itemsThrough(ledger, new FallbackBulkInsertStrategy(10)).bulkInsert(itemsStream(numberedItems('f', 50))), insertAll('p', 1)]),
    ],
    ['insert() in a nested transaction next to insert() in the outer one', 6, nestedNextToOuter],
    [
      'raw inserts in a transaction opened on the connection itself',
      3,
      () => connection().transaction((trx) => Promise.all(numberedItems('n', 3).map(({ code }) => rawInsert(code, trx)))),
    ],
  ]

  it.each(works)(
    '%s: the transaction sees every row, a rollback leaves none',
    async (_work, rows, work) => {
      const thrown = new Error('rolled back on purpose')
      const seen: { rows?: number } = {}

      const error = await rejectionOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(async () => {
            await work()
            seen.rows = (await rowsInTransaction(ledger)) - 1
            throw thrown
          })
        )
      )

      expect(await savedCodes()).toEqual([])
      expect(error).toBe(thrown)
      expect(seen.rows).toBe(rows)
    },
    TEST_MS
  )

  it(
    'lock() while a raw stream is read: the transaction holds the lock until its end',
    async () => {
      const other = connectKnexLedger('mssql', {}, 1)
      const lock = ({ scope }: IKnexLedger): Promise<void> => scope.lock('parallel-requests', { waitMs: 0 })
      const lockElsewhere = (): Promise<void> =>
        settledWithin(
          ANSWER_MS,
          other.scope.transaction(() => lock(other))
        )
      const seen: { during?: Error } = {}

      const outcome = await outcomeOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(async () => {
            await whileReading(manyRows(), () => lock(ledger))
            seen.during = await rejectionOf(lockElsewhere())
          })
        )
      )
      const after = await outcomeOf(lockElsewhere())
      await caught(settledWithin(ANSWER_MS, other.db.destroy()))

      expect(outcome).toBe('ok')
      expect(seen.during).toBeInstanceOf(LockNotGrantedError)
      expect(after).toBe('ok')
    },
    TEST_MS
  )

  it.each<[string, () => Promise<unknown>]>([
    ['insert()', () => ledger.items.insert({ code: 'late' })],
    ['a raw insert', () => rawInsert('late')],
  ])(
    '%s that waits behind an error with which SQL Server ends the transaction: it is refused, nothing is saved',
    async (_call, call) => {
      const seen: { late?: Error } = {}

      const outcome = await outcomeOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            const conversion = Promise.resolve(connection().raw("waitfor delay '00:00:00.1'; select cast('abc' as int)"))
            ;[, seen.late] = await Promise.all([caught(conversion), rejectionOf(call())])
          })
        )
      )

      expect(await savedCodes()).toEqual([])
      expect(outcome).not.toBe('ok')
      expect(seen.late?.message).toContain('SQL Server has ended this transaction, so this call was not sent')
    },
    TEST_MS
  )

  it(
    'an insert of the pool that waits in the queue of knex does not get into a transaction, so a rollback does not undo it',
    async () => {
      await others.stop()
      const outside = connectKnexLedger('mssql', {}, 1)
      const { requestQueue } = outside.db.client as { requestQueue: unknown[] }
      await firstRowOf(outside.db(MANY_ROWS_VIEW).select('*').stream())
      const insert = Promise.resolve(outside.db('kro_items').insert({ code: 'outside' }))
      await vi.waitFor(() => expect(requestQueue).toHaveLength(1))

      const error = await rejectionOf(
        ledger.scope.transaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await rawInsert('o2')
          throw new Error('rolled back on purpose')
        })
      )
      await vi.waitFor(async () => {
        await admin.db.raw('select 1 as next')
        expect(requestQueue).toHaveLength(0)
      }, ANSWER_MS)
      await settledWithin(ANSWER_MS, insert)
      await caught(settledWithin(ANSWER_MS, outside.db.destroy()))

      expect(error.message).toBe('rolled back on purpose')
      expect(await savedCodes()).toEqual(['outside'])
    },
    TEST_MS
  )

  it('raw inserts called in parallel are sent in the order of the calls', async () => {
    const codes = numberedItems('p', 6).map(({ code }) => code)

    await ledger.scope.transaction(() => Promise.all(codes.map((code) => rawInsert(code))))

    expect(await savedCodes()).toEqual(codes)
  })

  async function withKnexChanged<T>(change: Partial<IKnexPrototype>, work: () => Promise<T>): Promise<T> {
    await others.stop()
    const { prototype } = (ledger.db.client as { constructor: { prototype: IKnexPrototype } }).constructor
    const { requestQueue, _query, _stream } = prototype
    Object.assign(prototype, change)
    try {
      return await work()
    } finally {
      Object.assign(prototype, { requestQueue, _query, _stream })
    }
  }

  it.each(['_query', '_stream'])('a knex without %s(), on which the scope rests: the transaction does not open', async (method) => {
    const callback = vi.fn(() => Promise.resolve())

    const error = await withKnexChanged({ [method]: undefined }, () => rejectionOf(ledger.scope.transaction(callback)))

    expect(error.message).toContain('KnexConnectionScope does not support this version of knex')
    expect(callback).not.toHaveBeenCalled()
  })

  it('a knex without the shared queue: parallel calls of a transaction work as before', async () => {
    const outcome = await withKnexChanged({ requestQueue: undefined }, () =>
      outcomeOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(() => insertAll('p', 5))
        )
      )
    )

    expect(outcome).toBe('ok')
    expect(await savedCodes()).toHaveLength(5)
  })
})
