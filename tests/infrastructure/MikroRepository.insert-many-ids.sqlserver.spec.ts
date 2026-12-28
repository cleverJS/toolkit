import { BaseEntity, EntitySchema, raw, Type } from '@mikro-orm/core'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { MikroIdentityMapper } from '../../src'
import { MikroRepository } from '../../src/mikro'

import { isSqlServerConfigured, rejectionOf } from './support/calls'
import { IEveryMssqlType, MssqlTypesEntity, openEveryMssqlType } from './support/everyMssqlType'
import { closeLedger, connectLedger, ILedger } from './support/ledger'

interface INewOrder {
  id?: string
  code: string
  statusId: number
  note?: string | null
  size?: unknown
  loud?: string
}

type TKey = string | number

class UpperCaseType extends Type<string, string> {
  public convertToDatabaseValueSQL(key: string): string {
    return `upper(${key})`
  }

  public override getColumnType(): string {
    return 'nvarchar(20)'
  }
}

class NumberedOrder extends BaseEntity {}
class UuidOrder extends BaseEntity {}
class WatchedOrder extends BaseEntity {}
class ViewedOrder extends BaseEntity {}

const numberedId = { type: 'integer', primary: true, autoincrement: true }
const uuidId = { type: 'uuid', primary: true, defaultRaw: 'newid()' }
const fields = {
  code: { type: 'string' },
  statusId: { type: 'integer', fieldName: 'status_id' },
  note: { type: 'string', nullable: true },
  size: { type: 'integer', nullable: true },
  loud: { type: UpperCaseType, nullable: true },
}

const schemas = [
  new EntitySchema<any>({ class: NumberedOrder, tableName: 'oi_numbered', properties: { id: numberedId, ...fields } }),
  new EntitySchema<any>({ class: UuidOrder, tableName: 'oi_uuid', properties: { id: uuidId, ...fields } }),
  new EntitySchema<any>({ class: WatchedOrder, tableName: 'oi_watched', hasTriggers: true, properties: { id: numberedId, ...fields } }),
  new EntitySchema<any>({ class: ViewedOrder, tableName: 'oi_viewed', properties: { id: numberedId, ...fields } }),
]

const dropSql = `
  drop view if exists oi_viewed;
  drop table if exists oi_numbered, oi_uuid, oi_watched, oi_statuses;
  drop sequence if exists oi_sizes;
  if object_id('oi_rule') is not null drop rule oi_rule
`

function createSql(table: string, id: string): string {
  return `
    create table ${table} (
      id ${id} primary key, code nvarchar(40) not null, status_id int not null references oi_statuses (id),
      note nvarchar(20) null default 'by the table', size int null, loud nvarchar(20) null
    )
  `
}

function newOrders(count: number): INewOrder[] {
  return Array.from({ length: count }, (_value, index) => ({ code: `order ${index}`, statusId: 1 + ((index * 3) % 5) }))
}

describe.skipIf(!isSqlServerConfigured())('MikroRepository.insertMany() on SQL Server gives each item the id of its own row', () => {
  let ledger: ILedger

  const execute = async <Row>(sql: string): Promise<Row[]> => (await ledger.orm.em.getConnection().execute(sql)) as Row[]

  const ordersOf = (
    entityClass: new () => BaseEntity,
    mapper = new MikroIdentityMapper<INewOrder, BaseEntity>(entityClass)
  ): MikroRepository<BaseEntity, INewOrder> =>
    new MikroRepository<BaseEntity, INewOrder>(ledger.scope, mapper, { entityClass, conditionRegistry: ledger.conditionRegistry })

  const codesOf = async (table: string, ids: TKey[]): Promise<(string | undefined)[]> => {
    const rows = await execute<{ id: TKey; code: string }>(`select id, code from ${table}`)
    const codes = new Map(rows.map(({ id, code }) => [id, code]))
    return ids.map((id) => codes.get(id))
  }

  const insertsSent = (): string[] => ledger.sqlTexts.flatMap((text) => /(?:insert|merge) into \[oi_/.exec(text) ?? [])

  beforeAll(async () => {
    ledger = await connectLedger('mssql', {}, schemas)
  })

  afterAll(async () => {
    await execute(dropSql)
    await closeLedger(ledger)
  })

  beforeEach(async () => {
    await execute(dropSql)
    await execute('create table oi_statuses (id int primary key); insert into oi_statuses values (1), (2), (3), (4), (5)')
    await execute(createSql('oi_numbered', 'int identity'))
    await execute(createSql('oi_uuid', 'uniqueidentifier default newid()'))
    await execute(createSql('oi_watched', 'int identity'))
    await execute('create view oi_viewed as select * from oi_numbered')
    await execute('create trigger oi_watch on oi_watched after insert as begin set nocount on; declare @seen int = 1 end')
    ledger.sqlTexts.length = 0
  })

  it.each([
    ['a table with an identity key and a foreign key', NumberedOrder, 'oi_numbered'],
    ['a table whose key has the default newid()', UuidOrder, 'oi_uuid'],
    ['a table with a trigger', WatchedOrder, 'oi_watched'],
  ])('%s: the ids are right, and 700 rows take three statements', async (_name, entityClass, table) => {
    const orders = newOrders(700)

    const ids = await ordersOf(entityClass).insertMany<TKey[]>(orders)

    expect(insertsSent()).toEqual(Array(3).fill('merge into [oi_'))
    expect(await codesOf(table, ids)).toEqual(orders.map(({ code }) => code))
  })

  it('rows with different fields: the ids are right, and a missing field gets the default of the table', async () => {
    const orders = newOrders(300).map((order, index) => [order, { ...order, note: 'given' }, { ...order, note: null }][index % 3])

    const ids = await ordersOf(NumberedOrder).insertMany<number[]>(orders)

    expect(await codesOf('oi_numbered', ids)).toEqual(orders.map(({ code }) => code))
    expect(await execute('select note, count(*) as rows_with_it from oi_numbered group by note order by note')).toEqual([
      { note: null, rows_with_it: 100 },
      { note: 'by the table', rows_with_it: 100 },
      { note: 'given', rows_with_it: 100 },
    ])
  })

  it('a mapper that returns plain objects: the ids are right, and 700 rows take one statement', async () => {
    const mapper = Object.assign(new MikroIdentityMapper<INewOrder, BaseEntity>(NumberedOrder), {
      toEntity: (order: INewOrder) => ({ ...order }) as unknown as BaseEntity,
    })
    const orders = newOrders(700)

    const ids = await ordersOf(NumberedOrder, mapper).insertMany<number[]>(orders)

    expect(insertsSent()).toEqual(['merge into [oi_'])
    expect(await codesOf('oi_numbered', ids)).toEqual(orders.map(({ code }) => code))
  })

  it.each([5, 300])('%i items, some without an optional field: one statement, and the ids rise in the order of the items', async (count) => {
    const orders = newOrders(count).map((order, index) => (index % 3 ? order : { ...order, size: index }))

    await ordersOf(NumberedOrder).insertMany(orders)

    expect(insertsSent()).toEqual(['merge into [oi_'])
    expect(await execute('select code, size from oi_numbered order by id')).toEqual(orders.map(({ code, size = null }) => ({ code, size })))
  })

  it('the table is asked for its defaults only when the items have different fields', async () => {
    const questions = (): number => ledger.sqlTexts.filter((text) => text.includes('sys.columns')).length

    await ordersOf(NumberedOrder).insertMany(newOrders(3))
    expect(questions()).toBe(0)

    await ordersOf(NumberedOrder).insertMany([...newOrders(3), { ...newOrders(1)[0], size: 1 }])
    expect(questions()).toBe(1)
  })

  it('a default that a migration adds between two calls is used by the second', async () => {
    const [order] = newOrders(1)
    const orders = [order, { ...order, size: 1 }]

    await ordersOf(NumberedOrder).insertMany(orders)
    await execute('alter table oi_numbered add default 7 for size')
    await ordersOf(NumberedOrder).insertMany(orders)

    expect(await execute('select size from oi_numbered order by size')).toEqual([{ size: null }, { size: 1 }, { size: 1 }, { size: 7 }])
  })

  it('a view: a missing field gets the default of the table behind it', async () => {
    const [order] = newOrders(1)

    await ordersOf(ViewedOrder).insertMany([order, { ...order, note: 'given' }])

    expect(await execute('select note from oi_numbered order by note')).toEqual([{ note: 'by the table' }, { note: 'given' }])
  })

  it('more than 1000 rows never go in one statement, whatever batchSize the caller and MikroORM have', async () => {
    const orders = newOrders(1500).map((order) => ({ ...order, id: randomUUID() }))
    ledger.orm.config.set('batchSize', 5000)
    try {
      await ordersOf(UuidOrder).insertMany(orders, { batchSize: 1500 })
    } finally {
      ledger.orm.config.set('batchSize', 300)
    }

    expect(insertsSent()).toHaveLength(2)
    expect(await execute('select count(*) as saved from oi_uuid')).toEqual([{ saved: 1500 }])
  })

  it('rows that have their key need no number: the insert of MikroORM is sent as it is', async () => {
    const orders = newOrders(300).map((order) => ({ ...order, id: randomUUID() }))

    expect(await ordersOf(UuidOrder).insertMany(orders)).toEqual(orders.map(({ id }) => id))
    expect(insertsSent()).toEqual(['insert into [oi_'])
  })

  it.each([
    ['MikroORM builds a statement that the toolkit does not know', { loud: 'a' }, 0],
    ['SQL Server refuses the statement with the numbers', { size: raw('next value for oi_sizes') }, 1],
  ])('when %s, the rows go one by one in the same transaction, and the ids are right', async (_name, field, merges) => {
    await execute('create sequence oi_sizes as int')
    const orders = newOrders(200).map((order) => ({ ...order, ...field }))

    const ids = await ledger.scope.transaction(() => ordersOf(NumberedOrder).insertMany<number[]>(orders))

    expect(insertsSent()).toEqual([...Array<string>(merges).fill('merge into [oi_'), ...Array<string>(200).fill('insert into [oi_')])
    expect(await codesOf('oi_numbered', ids)).toEqual(orders.map(({ code }) => code))
  })

  it('when SQL Server refuses the second statement of a call, the call fails, and no row is saved, also none twice', async () => {
    await execute('create sequence oi_sizes as int')
    const [order] = newOrders(1)
    const refused = { ...order, size: raw('next value for oi_sizes') }

    const error = await rejectionOf(ordersOf(NumberedOrder).insertMany([{ ...order, note: 'given' }, refused, refused]))

    expect(error).toMatchObject({ number: 11719 })
    expect(insertsSent()).toEqual(['merge into [oi_', 'merge into [oi_'])
    expect(await execute('select count(*) as saved from oi_numbered')).toEqual([{ saved: 0 }])
  })

  it('when the refusal has ended the transaction, as with XACT_ABORT on, no row is sent one by one, and none is saved', async () => {
    await execute('create rule oi_rule as len(@code) > 0')
    await execute("exec sp_bindrule 'oi_rule', 'oi_numbered.code'")
    const aborting = await connectLedger('mssql', { options: { abortTransactionOnError: true } }, schemas)
    try {
      const orders = new MikroRepository<BaseEntity, INewOrder>(aborting.scope, new MikroIdentityMapper<INewOrder, BaseEntity>(NumberedOrder), {
        entityClass: NumberedOrder,
        conditionRegistry: aborting.conditionRegistry,
      })
      expect(await rejectionOf(orders.insertMany(newOrders(3)))).toMatchObject({ number: 358 })
    } finally {
      await aborting.orm.close(true)
    }

    expect(await execute('select count(*) as saved from oi_numbered')).toEqual([{ saved: 0 }])
  })

  it('every other insert of the service stays as MikroORM sends it', async () => {
    await ledger.scope.transaction(async () => {
      await ordersOf(NumberedOrder).insertMany(newOrders(2))
      const em = ledger.scope.getConnection()
      await em.insertMany(newOrders(2).map((order) => Object.assign(new NumberedOrder(), order)))
    })

    expect(insertsSent()).toEqual(['merge into [oi_', 'insert into [oi_'])
  })

  it('MikroORM alone still gives ids to other rows. When this fails, MikroORM has fixed it, and withRowNumbers() can go: see ADR 0007', async () => {
    const orders = newOrders(300)
    const given = orders.map(({ code }) => code)
    const values = orders.map(({ code, statusId }) => `('${code}', ${statusId})`).join(', ')
    const returned = await execute<{ code: string }>(`insert into oi_numbered (code, status_id) output inserted.code values ${values}`)
    const orderOfServer = returned.map(({ code }) => code)
    expect(orderOfServer, 'SQL Server returned the rows in the given order this time, so this test shows nothing').not.toEqual(given)
    await execute(`drop table oi_numbered; ${createSql('oi_numbered', 'int identity')}`)

    const ids = await ledger.orm.em.fork().insertMany(orders.map((order) => Object.assign(new NumberedOrder(), order)))

    expect(await codesOf('oi_numbered', ids as unknown as number[])).not.toEqual(given)
  })
})

describe.skipIf(!isSqlServerConfigured())('MikroRepository.insertMany() on SQL Server stores what MikroORM stores', () => {
  const rows = [
    { nmax: "it's (a, b), (c) ?", doc: { list: ['a)', '(b', '?'] }, bin: Buffer.from([0, 39, 63, 255]), dt3: new Date(1_700_000_000_123) },
    { nmax: 'D:\\data\\', doc: null, bin: null, dt3: null },
    { nmax: null, doc: ['x'], num: -5, big: '9007199254740993', amount: '-12345678901234.5678', flag: true },
    { nmax: 'last', day: '2024-02-29', uid: '0e984725-c51c-4bf4-9960-e1c80e27aba0', dbl: 0.1, flag: false },
  ]
  let types: IEveryMssqlType

  beforeAll(async () => {
    types = await openEveryMssqlType()
  })

  afterAll(async () => {
    await types.close()
  })

  it('texts, JSON, bytes, dates, numbers, null and missing fields', async () => {
    await types.orm.em.fork().insertMany(MssqlTypesEntity, rows)
    const expected = await types.savedBytes()
    await types.db('mt_types').delete()
    types.sent.length = 0

    await types.types().insertMany(rows)

    expect(types.sent.filter((text) => text.startsWith('insert'))).toEqual([])
    expect(await types.savedBytes()).toHaveLength(rows.length)
    expect(new Set((await types.savedBytes()).map((row) => JSON.stringify(row)))).toEqual(new Set(expected.map((row) => JSON.stringify(row))))
  })
})
