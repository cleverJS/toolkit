import knex, { Knex } from 'knex'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { FallbackBulkInsertStrategy } from '../../../src/knex'
import { KyselyChunkedBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, itemsStream, numberedItems } from '../support/calls'
import {
  closeKnexLedger,
  IKnexItem,
  IKnexLedger,
  openKnexLedger,
  seedKnexLedger,
  TDatabase,
  itemsThrough as throughKnex,
  committedCodes as writtenByKnex,
} from '../support/knexLedger'
import {
  closeLedger,
  connectLedger,
  IItem,
  ILedger,
  openLedger,
  seedLedger,
  itemsThrough as throughMikro,
  committedCodes as writtenByMikro,
} from '../support/ledger'

interface INewRow {
  code: string
  qty?: number
}

interface ITarget {
  bulkInsert: (rows: INewRow[], batchSize?: number) => Promise<number>
  codes: () => Promise<string[]>
  sentInserts: () => number
  seed: () => Promise<void>
  close: () => Promise<void>
}

function overKnex(ledger: IKnexLedger): ITarget {
  return {
    bulkInsert: (rows, batchSize) => throughKnex(ledger, new FallbackBulkInsertStrategy(batchSize)).bulkInsert(itemsStream<IKnexItem>(rows)),
    codes: () => writtenByKnex(ledger),
    sentInserts: () => ledger.sent.filter(({ sql }) => sql.startsWith('insert')).length,
    seed: () => seedKnexLedger(ledger),
    close: () => closeKnexLedger(ledger),
  }
}

function overMikro(ledger: ILedger): ITarget {
  return {
    bulkInsert: (rows, batchSize) => {
      const items = batchSize === undefined ? ledger.items : throughMikro(ledger, new KyselyChunkedBulkInsertStrategy(batchSize))
      return items.bulkInsert(itemsStream<IItem>(rows))
    },
    codes: () => writtenByMikro(ledger),
    sentInserts: () => ledger.sqlTexts.filter((sql) => sql.startsWith('insert')).length,
    seed: () => seedLedger(ledger),
    close: () => closeLedger(ledger),
  }
}

const strategies: [string, () => Promise<ITarget>][] = [
  ['FallbackBulkInsertStrategy', async () => overKnex(await openKnexLedger('mssql'))],
  ['KyselyChunkedBulkInsertStrategy', async () => overMikro(await openLedger('mssql'))],
]

describe.skipIf(!isSqlServerConfigured()).each(strategies)('%s on SQL Server', (_strategy, open) => {
  let target: ITarget

  beforeAll(async () => {
    target = await open()
  })

  afterAll(async () => {
    await target.close()
  })

  beforeEach(async () => {
    await target.seed()
  })

  const twoColumns = (count: number): INewRow[] => numberedItems('r', count).map((row, qty) => ({ ...row, qty }))

  it('the default batch of 1000 rows of two columns is sent as one statement', async () => {
    expect(await target.bulkInsert(twoColumns(1000))).toBe(1000)
    expect(target.sentInserts()).toBe(1)
    expect(await target.codes()).toHaveLength(1000)
  })

  it('a batchSize of 1500 rows is lowered to the 1000 rows one VALUES list takes', async () => {
    expect(await target.bulkInsert(numberedItems('r', 1500), 1500)).toBe(1500)
    expect(target.sentInserts()).toBe(2)
    expect(await target.codes()).toHaveLength(1500)
  })

  it('a batchSize smaller than the limit is kept', async () => {
    expect(await target.bulkInsert(twoColumns(10), 4)).toBe(10)
    expect(target.sentInserts()).toBe(3)
  })
})

const WIDE_TABLE = 'insert_limits_wide'
const MSSQL_WIDTH = 3
const POSTGRES_WIDTH = 70

function columnNames(width: number): string[] {
  return Array.from({ length: width }, (_value, index) => `c${index}`)
}

function wideRows(width: number, count: number): Record<string, number>[] {
  return Array.from({ length: count }, (_value, row) => Object.fromEntries(columnNames(width).map((column) => [column, row])))
}

async function createWideTable(db: Knex, width: number): Promise<void> {
  await db.schema.dropTableIfExists(WIDE_TABLE)
  await db.schema.createTable(WIDE_TABLE, (table) => {
    for (const column of columnNames(width)) {
      table.integer(column).notNullable()
    }
  })
}

async function countAndSum(db: Knex): Promise<{ rows: number; sum: number }> {
  const [row] = await db(WIDE_TABLE).count('* as rows').sum('c0 as sum')
  return { rows: Number(row.rows), sum: Number(row.sum) }
}

const wideTargets: [TDatabase, number][] = [['postgresql', POSTGRES_WIDTH]]
if (isSqlServerConfigured()) {
  wideTargets.push(['mssql', MSSQL_WIDTH])
}

describe.each(wideTargets)('1000 rows that together hold more values than one statement takes, on %s', (database, width) => {
  let knexLedger: IKnexLedger
  let mikroLedger: ILedger
  const objectToDBmapping = Object.fromEntries(columnNames(width).map((column) => [column, column]))

  beforeAll(async () => {
    knexLedger = await openKnexLedger(database)
    mikroLedger = await connectLedger(database)
  })

  afterAll(async () => {
    await knexLedger.db.schema.dropTableIfExists(WIDE_TABLE)
    await mikroLedger.orm.close(true)
    await closeKnexLedger(knexLedger)
  })

  beforeEach(async () => {
    await createWideTable(knexLedger.db, width)
  })

  it.each([undefined, 1000])('FallbackBulkInsertStrategy(%s) saves all of them', async (batchSize) => {
    const strategy = new FallbackBulkInsertStrategy(batchSize)

    expect(await strategy.execute(knexLedger.db, itemsStream(wideRows(width, 1000)), { table: WIDE_TABLE, objectToDBmapping })).toBe(1000)
    expect(await countAndSum(knexLedger.db)).toEqual({ rows: 1000, sum: 499_500 })
  })

  it.each([undefined, 1000])('KyselyChunkedBulkInsertStrategy(%s) saves all of them', async (batchSize) => {
    const strategy = new KyselyChunkedBulkInsertStrategy(batchSize)
    const kysely = (mikroLedger.orm.em as unknown as { getKysely(): Kysely<any> }).getKysely()

    const inserted = await strategy.execute({
      kysely,
      isInTransaction: false,
      table: WIDE_TABLE,
      stream: itemsStream(wideRows(width, 1000)),
      objectToDBmapping,
    })

    expect(inserted).toBe(1000)
    expect(await countAndSum(knexLedger.db)).toEqual({ rows: 1000, sum: 499_500 })
  })
})

describe('FallbackBulkInsertStrategy on SQLite', () => {
  let db: Knex

  beforeAll(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    await createWideTable(db, 1)
  })

  afterAll(async () => {
    await db.destroy()
  })

  it('the default batch is lowered to the 500 rows one statement of knex takes there', async () => {
    const options = { table: WIDE_TABLE, objectToDBmapping: { c0: 'c0' } }

    expect(await new FallbackBulkInsertStrategy().execute(db, itemsStream(wideRows(1, 1000)), options)).toBe(1000)
    expect(await countAndSum(db)).toEqual({ rows: 1000, sum: 499_500 })
  })
})
