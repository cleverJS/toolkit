import { BaseEntity, EntitySchema, Type } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { MikroIdentityMapper, TransactionRolledBackError } from '../../src'
import { MikroRepository } from '../../src/mikro'

import { caught, isSqlServerConfigured, numberedItems, rejectionOf, where } from './support/calls'
import {
  closeLedger,
  committedCodes,
  committedParentIds,
  connectLedger,
  ILedger,
  inRequest,
  ItemEntity,
  ParentEntity,
  seedLedger,
  TDatabase,
} from './support/ledger'

class PrefixedType extends Type<string, string> {
  public override convertToDatabaseValue(value: string): string {
    return value.replace('region:', '')
  }

  public override convertToJSValue(value: string): string {
    return value.startsWith('region:') ? value : `region:${value}`
  }

  public override getColumnType(): string {
    return 'varchar(20)'
  }
}

class CountryEntity extends BaseEntity {
  declare public code: string
}

class TownEntity extends BaseEntity {
  declare public region: string
  declare public code: string
}

class RegionEntity extends BaseEntity {
  declare public region: string
}

const region = { type: PrefixedType, primary: true }
const code = { type: 'string', length: 20, primary: true }

const schemas = [
  new EntitySchema<any>({ class: CountryEntity, tableName: 'im_countries', properties: { code } }),
  new EntitySchema<any>({ class: TownEntity, tableName: 'im_towns', properties: { region, code } }),
  new EntitySchema<any>({ class: RegionEntity, tableName: 'im_regions', properties: { region } }),
]

const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

describe.each(databases)('MikroRepository.insertMany() on %s', (database) => {
  let ledger: ILedger

  beforeAll(async () => {
    ledger = await connectLedger(database, {}, schemas)
    await ledger.orm.schema.drop()
    await ledger.orm.schema.create()
  })

  afterAll(async () => {
    await closeLedger(ledger)
  })

  beforeEach(async () => {
    await seedLedger(ledger)
  })

  const repositoryOf = <Row extends object>(entityClass: new () => BaseEntity): MikroRepository<BaseEntity, Row> =>
    new MikroRepository<BaseEntity, Row>(ledger.scope, new MikroIdentityMapper<Row, BaseEntity>(entityClass), {
      entityClass,
      conditionRegistry: ledger.conditionRegistry,
    })

  it.each([
    [1, 0],
    [2, 1],
  ])('%i row(s) outside a transaction: it opens %i transaction(s)', async (count, transactions) => {
    await ledger.items.insertMany(numberedItems('r', count))

    expect(ledger.sent.filter((message) => message.includes('begin'))).toHaveLength(transactions)
    expect(ledger.sent.filter((message) => message.includes('commit'))).toHaveLength(transactions)
  })

  it('the keys stand in the order of the items, also across the parts', async () => {
    const rows = numberedItems('r', 250)

    const ids = await ledger.items.insertMany<number[]>(rows, { batchSize: 100 })

    const saved = await ledger.items.findAll()
    const codes = new Map(saved.map(({ id, code }) => [id, code]))
    expect(ids.map((id) => codes.get(id))).toEqual(rows.map((row) => row.code))
  })

  it('a row that MikroORM refuses after the first part was sent, caught inside scope.transaction(): the transaction is rolled back', async () => {
    const rows = [...numberedItems('r', 200), {} as { code: string }]

    const error = await rejectionOf(ledger.scope.transaction(() => caught(ledger.items.insertMany(rows, { batchSize: 100 }))))

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('its own transaction saves the rows of the call and nothing else that the EntityManager of the request holds', async () => {
    await inRequest(ledger, async () => {
      const em = ledger.scope.getConnection()
      const held = await em.findOneOrFail(ItemEntity, { code: 'dup' })
      held.qty = 7
      em.persist(em.create(ParentEntity, { id: 2 }))
      await ledger.items.insertMany(numberedItems('r', 2))
    })

    expect(await committedCodes(ledger)).toEqual(['r0', 'r1'])
    expect(await ledger.items.findOne(where({ code: 'dup' }))).toMatchObject({ qty: null })
    expect(await committedParentIds(ledger)).toEqual([1])
  })

  it('the keys that are texts come back as texts', async () => {
    const countries = repositoryOf<{ code: string }>(CountryEntity)

    const keys = await countries.insertMany<string[]>([{ code: 'si' }, { code: 'hr' }])

    expect(keys).toEqual(['si', 'hr'])
    expect(await countries.findById(keys[0])).toMatchObject({ code: 'si' })
  })

  it('a composite key comes back as an object with the values that insert() gives', async () => {
    const towns = repositoryOf<{ region: string; code: string }>(TownEntity)
    const { region, code } = await towns.insert({ region: 'region:north', code: 'a' })

    const keys = await towns.insertMany<Record<string, string>[]>([{ region: 'region:north', code: 'b' }])

    expect({ region, code }).toEqual({ region: 'region:north', code: 'a' })
    expect(keys).toEqual([{ region: 'region:north', code: 'b' }])
    expect(await towns.findById(keys[0])).toMatchObject({ code: 'b' })
  })

  it('a key with a custom type comes back as the value that insert() gives', async () => {
    const regions = repositoryOf<{ region: string }>(RegionEntity)

    expect(await regions.insertMany([{ region: 'region:south' }, { region: 'region:west' }])).toEqual(['region:south', 'region:west'])
    expect(await regions.findById('region:south')).toMatchObject({ region: 'region:south' })
  })
})
