import { BaseEntity, Collection, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { MikroIdentityMapper } from '../../src'
import { allowBulkLoad, IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../src/mikro'

import { drain, rejectionOf } from './support/calls'
import { sourceOf, TRow } from './support/everyType'
import { connectionConfig, TDatabase } from './support/knexLedger'
import { databases, registry } from './support/streamTargets'

class WarehouseEntity extends BaseEntity {}
class FieldsFirstEntity extends BaseEntity {
  public warehouseId?: number = undefined
  public region?: string = undefined
  public warehouse?: unknown = undefined
}
class RelationFirstEntity extends BaseEntity {
  public warehouse?: unknown = undefined
  public warehouseId?: number = undefined
  public region?: string = undefined
}
class AuthorEntity extends BaseEntity {
  public name?: string
  public books = new Collection<BookEntity>(this)
  public tags = new Collection<TagEntity>(this)
  public cover?: unknown = undefined
  public home?: unknown = undefined
}
class BookEntity extends BaseEntity {
  public author?: unknown = undefined
  public authorId?: number = undefined
}
class TagEntity extends BaseEntity {}
class CoverEntity extends BaseEntity {}
class ShopEntity extends BaseEntity {}
class ShelfEntity extends BaseEntity {}
class LabelledShelfEntity extends BaseEntity {}
class Place {}

const id = { type: 'integer', primary: true, autoincrement: true }
const givenId = { ...id, autoincrement: false }
const warehouse = { kind: 'm:1', entity: () => WarehouseEntity, joinColumns: ['warehouse_id', 'region'], nullable: true }
const warehouseId = { type: 'integer', fieldName: 'warehouse_id', nullable: true }
const region = { type: 'string', length: 10, nullable: true }
const shop = { kind: 'm:1', entity: () => ShopEntity, joinColumns: ['shop_region', 'shop_code'], nullable: true }
const partOfShopKey = { type: 'string', length: 20, primary: true }

const schemaOf = (entity: new () => object, tableName: string, properties: object): EntitySchema<any> =>
  new EntitySchema<any>({ class: entity, tableName, properties: properties as never })

const entities = [
  schemaOf(WarehouseEntity, 'sc_warehouses', { id: givenId, region: { type: 'string', length: 10, primary: true } }),
  schemaOf(FieldsFirstEntity, 'sc_fields_first', { id, warehouseId, region, warehouse }),
  schemaOf(RelationFirstEntity, 'sc_relation_first', { id, warehouse, warehouseId, region }),
  schemaOf(AuthorEntity, 'sc_authors', {
    id,
    name: { type: 'string', length: 20 },
    books: { kind: '1:m', entity: () => BookEntity, mappedBy: 'author' },
    tags: { kind: 'm:n', entity: () => TagEntity, pivotTable: 'sc_author_tags' },
    cover: { kind: '1:1', entity: () => CoverEntity, mappedBy: 'author' },
    home: { kind: 'embedded', entity: () => Place, nullable: true },
  }),
  schemaOf(BookEntity, 'sc_books', {
    id,
    author: { kind: 'm:1', entity: () => AuthorEntity, nullable: true },
    authorId: { type: 'integer', fieldName: 'author_id', persist: false, nullable: true },
  }),
  schemaOf(TagEntity, 'sc_tags', { id: givenId }),
  schemaOf(CoverEntity, 'sc_covers', { id, author: { kind: '1:1', entity: () => AuthorEntity, owner: true, nullable: true } }),
  schemaOf(ShopEntity, 'sc_shops', { region: partOfShopKey, code: partOfShopKey }),
  schemaOf(ShelfEntity, 'sc_shelves', { id, shop }),
  schemaOf(LabelledShelfEntity, 'sc_labelled_shelves', { id, shop, code: { type: 'string', length: 20, fieldName: 'shop_code', nullable: true } }),
  new EntitySchema<any>({ class: Place, embeddable: true, properties: { city: { type: 'string', nullable: true } } }),
]

const waysOf: Record<TDatabase, [string, IMikroBulkInsertStrategy | undefined][]> = {
  postgresql: [
    ['COPY', undefined],
    ['batches', new KyselyChunkedBulkInsertStrategy()],
  ],
  mssql: [
    ['BulkLoad', undefined],
    ['batches', new KyselyChunkedBulkInsertStrategy()],
  ],
}

const withBoth: [string, new () => BaseEntity, string][] = [
  ['the plain fields are declared first', FieldsFirstEntity, 'sc_fields_first'],
  ['the relation is declared first', RelationFirstEntity, 'sc_relation_first'],
]

describe.each(databases)('MikroRepository over columns that two properties share, and properties without a column, on %s', (database) => {
  let orm: MikroORM

  beforeAll(async () => {
    const { host, port, user, password, database: dbName } = connectionConfig(database).connection as unknown as Record<string, string>
    const common = { entities, host, port: Number(port), user, password, dbName, pool: { min: 0, max: 1 }, logger: () => undefined }
    orm = await (database === 'mssql'
      ? MsSqlMikroORM.init({ ...common, driverOptions: { options: { trustServerCertificate: true } }, onCreateConnection: allowBulkLoad })
      : PostgreSqlMikroORM.init(common))
    await orm.schema.drop()
    await orm.schema.create()
    await query("insert into sc_warehouses (id, region) values (7, 'eu'), (8, 'us')")
  })

  beforeEach(async () => {
    for (const table of ['sc_fields_first', 'sc_relation_first', 'sc_shelves', 'sc_labelled_shelves', 'sc_books', 'sc_authors']) {
      await query(`delete from ${table}`)
    }
  })

  afterAll(async () => {
    await orm.schema.drop()
    await orm.close(true)
  })

  function query(text: string): Promise<TRow[]> {
    return (orm.em.getConnection() as unknown as { execute(sql: string): Promise<TRow[]> }).execute(text)
  }

  function repositoryOf(entityClass: new () => BaseEntity, bulkInsertStrategy?: IMikroBulkInsertStrategy): MikroRepository<BaseEntity, TRow> {
    const mapper = new MikroIdentityMapper<TRow, BaseEntity>(entityClass)
    const scope = new MikroConnectionScope(orm.em.fork())
    return new MikroRepository<BaseEntity, TRow>(scope, mapper, { entityClass, conditionRegistry: registry(database), bulkInsertStrategy })
  }

  async function storedIn(table: string): Promise<string[]> {
    const rows = await query(`select warehouse_id, region from ${table} order by id`)
    return rows.map((row) => `${String(row.warehouse_id)}/${String(row.region)}`)
  }

  describe.each(waysOf[database])('bulkInsert() with %s', (_way, strategy) => {
    it.each(withBoth)('%s: their values are stored, although the relation has none', async (_order, entity, table) => {
      const rows = [
        { warehouseId: 7, region: 'eu' },
        { warehouseId: 8, region: 'us', warehouse: null },
        { warehouseId: null, region: null },
      ]

      expect(await repositoryOf(entity, strategy).bulkInsert(sourceOf(rows))).toBe(3)

      expect(await storedIn(table)).toEqual(['7/eu', '8/us', 'null/null'])
    })

    it.each(withBoth)(
      '%s: a relation over several columns that carries the key itself is refused, and nothing is saved',
      async (_order, entity, table) => {
        const rows = [{ warehouseId: 7, region: 'eu' }, { warehouse: [8, 'us'] }]

        const error = await rejectionOf(repositoryOf(entity, strategy).bulkInsert(sourceOf(rows)))

        expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
        expect(error.message).toBe(
          'bulkInsert() cannot split the key of "warehouse" into its columns. Give the plain fields of these columns, or use insertMany().'
        )
        expect(await storedIn(table)).toEqual([])
      }
    )

    it.each(withBoth)('%s: they decide when they have the whole key, whatever the relation holds', async (_order, entity, table) => {
      const rows = [
        { warehouseId: 7, region: 'eu', warehouse: [7, 'eu'] },
        { warehouseId: 7, region: 'eu', warehouse: 7 },
        { warehouseId: 7, region: 'eu', warehouse: [8, 'us'] },
      ]

      await repositoryOf(entity, strategy).bulkInsert(sourceOf(rows))

      expect(await storedIn(table)).toEqual(['7/eu', '7/eu', '7/eu'])
    })

    it.each<[string, TRow]>([
      ['the first part', { warehouseId: null, region: 'eu' }],
      ['the second part', { warehouseId: 7, region: null }],
      ['every part', { warehouseId: null, region: null }],
    ])('a key in the relation is not lost when a plain field has null for %s of it: the row is refused', async (_part, plainFields) => {
      const fieldsFirst = repositoryOf(FieldsFirstEntity, strategy)

      const error = await rejectionOf(fieldsFirst.bulkInsert(sourceOf([{ ...plainFields, warehouse: [7, 'eu'] }])))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(await storedIn('sc_fields_first')).toEqual([])
    })

    it.each(withBoth)('%s: rows that stream() gives are stored as they were, also with a part of the key empty', async (_order, entity, table) => {
      await query(`insert into ${table} (warehouse_id, region) values (7, 'eu')`)
      await query(`insert into ${table} (warehouse_id, region) values (8, null)`)
      await query(`insert into ${table} (warehouse_id, region) values (null, 'us')`)
      await query(`insert into ${table} (warehouse_id, region) values (null, null)`)
      const stored = await storedIn(table)
      const source = repositoryOf(entity)
      const rows = await drain(source.stream({ select: ['warehouse', 'warehouseId', 'region'], sort: { id: 'asc' } }))
      await query(`delete from ${table}`)

      await repositoryOf(entity, strategy).bulkInsert(sourceOf(rows as TRow[]))

      expect(await storedIn(table)).toEqual(stored)
    })

    it.each<[string, new () => BaseEntity, string, TRow]>([
      ['without plain fields', ShelfEntity, 'sc_shelves', {}],
      ['with a plain field for the second column only', LabelledShelfEntity, 'sc_labelled_shelves', { code: 'w7' }],
    ])('a relation over two text columns %s: its key is refused, and not stored as one text', async (_which, entity, table, plainFields) => {
      const shelves = repositoryOf(entity, strategy)

      const error = await rejectionOf(shelves.bulkInsert(sourceOf([{ ...plainFields, shop: ['eu', 'w7'] }])))
      const savedByRefused = await query(`select shop_region, shop_code from ${table}`)
      await shelves.bulkInsert(sourceOf([{ ...plainFields, shop: null }]))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(savedByRefused).toEqual([])
      expect(await query(`select shop_region, shop_code from ${table}`)).toEqual([{ shop_region: null, shop_code: plainFields.code ?? null }])
    })

    it('a relation over one column and a plain field that is not saved: the plain field is stored, or the relation where that has no value', async () => {
      await query("insert into sc_authors (name) values ('Ana')")
      const [{ id: ana }] = await query('select id from sc_authors')
      const rows = [{ authorId: ana }, { author: ana }, { author: ana, authorId: null }, { author: 0, authorId: ana }, { author: null }]

      await repositoryOf(BookEntity, strategy).bulkInsert(sourceOf(rows))

      const stored = await query('select author_id from sc_books order by id')
      expect(stored.map((book) => book.author_id)).toEqual([ana, ana, ana, ana, null])
    })

    it.each<[string, TRow]>([
      ['has not touched', {}],
      ['gives as empty', { books: [], tags: [], cover: null, home: null }],
    ])('collections and other properties without a column that the caller %s are left out', async (_how, others) => {
      await repositoryOf(AuthorEntity, strategy).bulkInsert(sourceOf([{ name: 'Ana', ...others }]))

      expect(await query('select name from sc_authors')).toEqual([{ name: 'Ana' }])
    })

    it.each<[string, () => unknown]>([
      ['books', () => [new BookEntity()]],
      ['tags', () => [new TagEntity()]],
      ['cover', () => new CoverEntity()],
      ['home', () => ({ city: 'Bled' })],
    ])('%s with a value is not lost: the insert fails, also when only a later row has it, and nothing is saved', async (field, value) => {
      const authors = repositoryOf(AuthorEntity, strategy)
      const filled = { name: 'Bor', [field]: value() }

      const inFirstRow = await rejectionOf(authors.bulkInsert(sourceOf([filled])))
      const inLaterRow = await rejectionOf(authors.bulkInsert(sourceOf([{ name: 'Ana' }, filled])))

      expect(inFirstRow).toBeInstanceOf(Error)
      expect(inLaterRow).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(inLaterRow.message).toContain(`has the field "${field}", which the first row does not have`)
      expect(await query('select name from sc_authors')).toEqual([])
    })
  })

  describe.each(withBoth)('stream(), %s', (_order, entity, table) => {
    const selects: [string, string[] | undefined][] = [
      ['all fields', undefined],
      ['a plain field', ['id', 'warehouseId']],
      ['the plain fields and the relation', ['id', 'warehouse', 'warehouseId', 'region']],
    ]
    const plainFieldsOf = (row: unknown): TRow => {
      const { id: key, warehouseId: plain, region: part } = row as TRow
      return { id: key, warehouseId: plain, region: part }
    }

    it.each(selects)('%s: the plain fields have the values that findAll() and findPartial() give them', async (_name, select) => {
      await query(`insert into ${table} (warehouse_id, region) values (7, 'eu')`)
      const rows = repositoryOf(entity)

      const found = await (select ? rows.findPartial({ select }) : rows.findAll({}))
      const streamed = await drain(rows.stream({ select }))

      expect(streamed.map(plainFieldsOf)).toEqual(found.map(plainFieldsOf))
      expect(streamed).toMatchObject([{ warehouseId: 7 }])
    })
  })

  it('stream() gives a column under a plain field that is not saved and under the relation', async () => {
    await query("insert into sc_authors (name) values ('Ana')")
    const [author] = await query('select id from sc_authors')
    await query(`insert into sc_books (author_id) values (${String(author.id)})`)

    expect(await drain(repositoryOf(BookEntity).stream({ select: ['authorId'] }))).toEqual([{ author: author.id, authorId: author.id }])
  })
})
