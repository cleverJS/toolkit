import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, IMapper, MikroIdentityMapper, TransactionRolledBackError } from '../../src'
import { KnexRepository } from '../../src/knex'
import { MikroRepository } from '../../src/mikro'

import { caught, isSqlServerConfigured, numberedItems, rejectionOf } from './support/calls'
import * as knex from './support/knexLedger'
import * as mikro from './support/ledger'
import { TItems } from './support/repositorySides'

interface ISubject {
  items: TItems
  itemsNotMapping: (code: string) => TItems
  transaction: <T>(work: () => Promise<T>) => Promise<T>
  statements: () => string[]
  savedCodes: () => Promise<string[]>
  seed: () => Promise<void>
  close: () => Promise<void>
}

type TSide = [library: string, database: knex.TDatabase, open: (database: knex.TDatabase) => Promise<ISubject>]

function notMapping<Row extends { code: string }, Entity>(mapper: IMapper<Row, Entity>, code: string): IMapper<Row, Entity> {
  const toEntity = (row: Row): Entity => {
    if (row.code === code) {
      throw new Error(`no mapping for ${code}`)
    }
    return mapper.toEntity(row)
  }
  return Object.assign(Object.create(mapper) as IMapper<Row, Entity>, { toEntity })
}

async function openKnexSubject(database: knex.TDatabase): Promise<ISubject> {
  const ledger = await knex.openKnexLedger(database)
  const config = { table: 'kro_items', primary: ['id'], conditionRegistry: ledger.conditionRegistry }
  return {
    items: ledger.items,
    itemsNotMapping: (code) =>
      new KnexRepository<knex.IKnexItem, knex.IKnexItem, 'id'>(ledger.scope, notMapping(new IdentityMapper<knex.IKnexItem>(), code), config),
    transaction: (work) => ledger.scope.transaction(work),
    statements: () => ledger.sent.map(({ sql }) => sql),
    savedCodes: () => knex.committedCodes(ledger),
    seed: () => knex.seedKnexLedger(ledger),
    close: () => knex.closeKnexLedger(ledger),
  }
}

async function openMikroSubject(database: knex.TDatabase): Promise<ISubject> {
  const ledger = await mikro.openLedger(database)
  const mapper = new MikroIdentityMapper<mikro.IItem, mikro.ItemEntity>(mikro.ItemEntity)
  const config = { entityClass: mikro.ItemEntity, conditionRegistry: ledger.conditionRegistry }
  return {
    items: ledger.items,
    itemsNotMapping: (code) => new MikroRepository<mikro.ItemEntity, mikro.IItem, 'id'>(ledger.scope, notMapping(mapper, code), config),
    transaction: (work) => ledger.scope.transaction(work),
    statements: () => ledger.sqlTexts,
    savedCodes: () => mikro.committedCodes(ledger),
    seed: () => mikro.seedLedger(ledger),
    close: () => mikro.closeLedger(ledger),
  }
}

const allSides: TSide[] = [
  ['KnexRepository', 'postgresql', openKnexSubject],
  ['KnexRepository', 'mssql', openKnexSubject],
  ['MikroRepository', 'postgresql', openMikroSubject],
  ['MikroRepository', 'mssql', openMikroSubject],
]
const sides = allSides.filter(([, database]) => database === 'postgresql' || isSqlServerConfigured())

const withDuplicateAtTheEnd = [...numberedItems('r', 249), { code: 'dup' }]

describe.each(sides)('insertMany() in parts, %s on %s', (_library, database, open) => {
  let subject: ISubject

  const rowsPerInsert = (): number[] =>
    subject
      .statements()
      .filter((text) => /^(insert|merge) into/i.test(text))
      .map((text) => text.split('), (').length)

  beforeAll(async () => {
    subject = await open(database)
  })

  afterAll(async () => {
    await subject.close()
  })

  beforeEach(async () => {
    await subject.seed()
  })

  it('batchSize is the most rows of one insert', async () => {
    const result = await subject.items.insertMany<unknown[]>(numberedItems('r', 250), { batchSize: 100 })

    expect(rowsPerInsert()).toEqual([100, 100, 50])
    expect(result).toHaveLength(250)
    expect(await subject.savedCodes()).toHaveLength(250)
  })

  it('without batchSize one insert has at most 1000 rows', async () => {
    await subject.items.insertMany(numberedItems('r', 2100))

    expect(Math.max(...rowsPerInsert())).toBeLessThanOrEqual(1000)
    expect(await subject.savedCodes()).toHaveLength(2100)
  })

  it.each([0, -1, 1.5, NaN, '100' as unknown as number])('a batchSize of %s is refused, and nothing is sent', async (batchSize) => {
    const error = await rejectionOf(subject.items.insertMany(numberedItems('r', 2), { batchSize }))

    expect(error.message).toBe(`insertMany(): batchSize must be a positive integer, got ${batchSize}`)
    expect(subject.statements()).toEqual([])
  })

  it('outside a transaction, a row refused in the last part leaves no row, and the caller gets the error of the database', async () => {
    const error = await rejectionOf(subject.items.insertMany(withDuplicateAtTheEnd, { batchSize: 100 }))

    expect(error).toMatchObject(database === 'mssql' ? { number: 2601 } : { code: '23505' })
    expect(rowsPerInsert()).toHaveLength(3)
    expect(await subject.savedCodes()).toEqual([])
  })

  it('inside scope.transaction() the parts belong to that transaction', async () => {
    const undone = new Error('undone')

    const error = await rejectionOf(
      subject.transaction(async () => {
        await subject.items.insertMany(numberedItems('r', 250), { batchSize: 100 })
        throw undone
      })
    )

    expect(error).toBe(undone)
    expect(subject.statements().filter((text) => /save/i.test(text))).toEqual([])
    expect(await subject.savedCodes()).toEqual([])
  })

  it('inside scope.transaction(), a row refused in the last part, caught by the code, makes the transaction rollback-only', async () => {
    const error = await rejectionOf(subject.transaction(() => caught(subject.items.insertMany(withDuplicateAtTheEnd, { batchSize: 100 }))))

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(await subject.savedCodes()).toEqual([])
  })

  it('a mapper that fails on the last row: no part is sent, and the transaction that catches the error can go on', async () => {
    const items = subject.itemsNotMapping('r249')

    await subject.transaction(async () => {
      await items.insertMany([{ code: 'before' }])
      await caught(items.insertMany(numberedItems('r', 250), { batchSize: 100 }))
    })

    expect(await subject.savedCodes()).toEqual(['before'])
  })
})
