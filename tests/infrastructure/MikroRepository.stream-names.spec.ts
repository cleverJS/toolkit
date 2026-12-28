import { ConditionBuilder } from '@cleverjs/condition-builder'
import { BaseEntity, EntitySchema } from '@mikro-orm/core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { IMapper, MikroFieldMapper, MikroIdentityMapper } from '../../src'
import { MikroRepository } from '../../src/mikro'

import { connectLedger, drain, ILedger, isSqlServerConfigured, TDatabase } from './support/ledger'

const CREATED_AT = new Date('2026-07-01T10:00:00.000Z')

class ShelfEntity extends BaseEntity {}
class ChapterEntity extends BaseEntity {}
class TagEntity extends BaseEntity {}
class CoverEntity extends BaseEntity {}
class HouseEntity extends BaseEntity {}
class Address {}
class BookEntity extends BaseEntity {
  declare public id: number
  declare public name: string
  declare public label: string
  declare public active: boolean
  declare public created: Date
}

interface IBook {
  id: number
  name: string
  label: string
  isActive: boolean
  createdAt: Date
  shelf: number
}

const id = { type: 'integer', primary: true, autoincrement: true } as const
const bookSchema = new EntitySchema<any>({
  class: BookEntity,
  tableName: 'sn_books',
  properties: {
    id,
    name: { type: 'string', length: 20, fieldName: 'title' },
    label: { type: 'string', length: 20, fieldName: 'name' },
    active: { type: 'boolean', fieldName: 'is_active' },
    created: { type: 'Date', fieldName: 'created_at' },
    shelf: { kind: 'm:1', entity: () => ShelfEntity, nullable: true },
    chapters: { kind: '1:m', entity: () => ChapterEntity, mappedBy: 'book' },
    tags: { kind: 'm:n', entity: () => TagEntity, pivotTable: 'sn_book_tags' },
    cover: { kind: '1:1', entity: () => CoverEntity, mappedBy: 'book' },
    score: { type: 'integer', persist: false },
  },
})
const otherSchemas = [
  new EntitySchema<any>({
    class: HouseEntity,
    tableName: 'sn_houses',
    properties: {
      id,
      street: { type: 'string', length: 20 },
      previous: { kind: 'embedded', entity: () => Address, object: true, nullable: true },
    },
  }),
  new EntitySchema<any>({ class: Address, embeddable: true, properties: { street: { type: 'string', nullable: true } } }),
  new EntitySchema<any>({ class: ShelfEntity, tableName: 'sn_shelves', properties: { id } }),
  new EntitySchema<any>({ class: ChapterEntity, tableName: 'sn_chapters', properties: { id, book: { kind: 'm:1', entity: () => BookEntity } } }),
  new EntitySchema<any>({ class: TagEntity, tableName: 'sn_tags', properties: { id } }),
  new EntitySchema<any>({
    class: CoverEntity,
    tableName: 'sn_covers',
    properties: { id, book: { kind: '1:1', entity: () => BookEntity, owner: true } },
  }),
]

const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

describe.each(databases)('the names that MikroRepository.stream() takes and gives, on %s', (database) => {
  let ledger: ILedger

  beforeAll(async () => {
    ledger = await connectLedger(database, {}, [bookSchema, ...otherSchemas])
    await ledger.orm.schema.drop()
    await ledger.orm.schema.create()

    await ledger.orm.em.getConnection().execute('insert into sn_shelves default values')
    const books = renamed()
    await books.insert({ name: 'first', label: 'c', isActive: true, createdAt: CREATED_AT, shelf: 1 })
    await books.insert({ name: 'second', label: 'b', isActive: false, createdAt: CREATED_AT, shelf: 1 })
    await books.insert({ name: 'third', label: 'a', isActive: true, createdAt: CREATED_AT, shelf: 1 })
  })

  afterAll(async () => {
    await ledger.orm.schema.drop()
    await ledger.orm.close(true)
  })

  function repositoryWith<Domain>(mapper: IMapper<Domain, BookEntity>): MikroRepository<BookEntity, Domain, never> {
    return new MikroRepository<BookEntity, Domain>(ledger.scope, mapper, { entityClass: BookEntity, conditionRegistry: ledger.conditionRegistry })
  }

  function renamed(): MikroRepository<BookEntity, Omit<IBook, 'id'>> {
    return repositoryWith(new MikroFieldMapper<Omit<IBook, 'id'>, BookEntity>(BookEntity, { isActive: 'active', createdAt: 'created' }))
  }

  function plain(): MikroRepository<BookEntity, BookEntity> {
    return repositoryWith(new MikroIdentityMapper<BookEntity, BookEntity>(BookEntity))
  }

  it('an entity with relations and a field that is not saved: a row has the property names, and the key of a relation', async () => {
    const rows = (await drain(plain().stream({ sort: { id: 'asc' } }))) as BookEntity[]

    expect(rows).toHaveLength(3)
    const [{ created, ...row }] = rows
    expect(row).toEqual({ id: 1, name: 'first', label: 'c', active: true, shelf: 1 })
    expect(new Date(created)).toEqual(CREATED_AT)
  })

  it('and the domain names behind a mapper that renames', async () => {
    const [{ createdAt, ...row }] = (await drain(renamed().stream({ sort: { id: 'asc' } }))) as IBook[]

    expect(row).toEqual({ id: 1, name: 'first', label: 'c', isActive: true, shelf: 1 })
    expect(new Date(createdAt)).toEqual(CREATED_AT)
  })

  it.each([
    ['property names', () => plain(), 'active', 'active'],
    ['column names', () => plain(), 'is_active', 'active'],
    ['domain names behind a mapper', () => renamed(), 'isActive', 'isActive'],
    ['property names behind a mapper', () => renamed(), 'active', 'isActive'],
    ['column names behind a mapper', () => renamed(), 'is_active', 'isActive'],
  ])('%s in select, sort and condition', async (_names, repository, name, key) => {
    const filtered = ConditionBuilder.create({ [name]: true }).build()

    expect(await drain(repository().stream({ select: ['id', name], condition: filtered, sort: { id: 'desc' } }))).toEqual([
      { id: 3, [key]: true },
      { id: 1, [key]: true },
    ])
    expect(await drain(repository().stream({ select: ['id'], sort: { [name]: 'asc', id: 'asc' } }))).toEqual([{ id: 2 }, { id: 1 }, { id: 3 }])
  })

  it('a name that is a property, and the column of another one, is the property, as in findAll()', async () => {
    const payload = { condition: ConditionBuilder.create({ name: { $ne: 'third' } }).build(), sort: { name: 'desc' as const } }

    const streamed = (await drain(plain().stream({ ...payload, select: ['name'] }))) as BookEntity[]
    const found = await plain().findAll(payload)

    expect(streamed).toEqual([{ name: 'second' }, { name: 'first' }])
    expect(streamed.map(({ name }) => name)).toEqual(found.map(({ name }) => name))
  })

  it('a column keeps its own name when an embeddable in a JSON column has a part of the same name', async () => {
    await ledger.orm.em.getConnection().execute('insert into sn_houses (street, previous) values (\'Main Street\', \'{"street":"Old Street"}\')')
    const mapper = new MikroIdentityMapper<HouseEntity, HouseEntity>(HouseEntity)
    const houses = new MikroRepository(ledger.scope, mapper, { entityClass: HouseEntity, conditionRegistry: ledger.conditionRegistry })

    const [house] = (await drain(houses.stream({}))) as HouseEntity[]

    expect(house).toMatchObject({ street: 'Main Street' })
    expect(Object.keys(house)).toEqual(['id', 'street', 'previous'])
    expect(await drain(houses.stream({ select: ['street'] }))).toEqual([{ street: 'Main Street' }])
  })

  it('a text that is no name is refused in select and in sort', () => {
    expect(() => plain().stream({ select: ['id as other'] })).toThrow('Invalid select field name')
    expect(() => plain().stream({ sort: { 'id; drop': 'asc' } as never })).toThrow('Invalid sort field name')
  })

  it('the MikroFieldMapper of docs/repositories.md: findAll() and stream() read back what insert() saved, by domain names', async () => {
    const payload = { condition: ConditionBuilder.create({ isActive: true }).build(), sort: { createdAt: 'asc', id: 'asc' } as const }

    expect(await renamed().findAll(payload)).toMatchObject([
      { name: 'first', isActive: true, createdAt: CREATED_AT },
      { name: 'third', isActive: true, createdAt: CREATED_AT },
    ])
    expect(await drain(renamed().stream(payload))).toMatchObject([
      { name: 'first', isActive: true },
      { name: 'third', isActive: true },
    ])
  })
})
