import { ArrayType, BaseEntity, BlobType, EntitySchema, MikroORM, StringType, TextType, Type, types } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, IMapper } from '../../../src'
import {
  allowBulkLoad,
  IMikroBulkInsertStrategy,
  ITediousConnection,
  KyselyChunkedBulkInsertStrategy,
  MikroConnectionScope,
  MikroRepository,
  MssqlBulkLoadBulkInsertStrategy,
} from '../../../src/mikro'
import { rejectionOf } from '../support/calls'
import { sourceOf, TRow } from '../support/everyType'
import { connectionConfig, TDatabase } from '../support/knexLedger'
import { databases, registry } from '../support/streamTargets'
import { openTediousConnection } from '../support/tediousConnection'

class TypedEntity extends BaseEntity {}

class ShoutType extends Type<string, string> {
  public override convertToDatabaseValue(value: string): string {
    return `${value}!`
  }
}

const wideText: Record<TDatabase, string> = { postgresql: 'text[]', mssql: 'nvarchar(max)' }

const propertiesOn = (database: TDatabase): Record<string, object> => ({
  id: { type: 'integer', primary: true, autoincrement: true },
  tags: { type: 'string[]', columnType: wideText[database] },
  sizes: { type: 'number[]' },
  levels: { enum: true, array: true, items: ['low', 'high', 'a,b'] },
  ranks: { enum: true, array: true, items: [1, 2] },
  keys: { type: types.bigint, array: true },
  prices: { type: types.decimal, array: true },
  days: { type: types.date, array: true },
  flags: { type: types.boolean, array: true },
  uids: { type: types.uuid, array: true },
  cents: { type: new ArrayType<number>(Number, (item) => String(item * 100)) },
  shouts: { type: ShoutType, array: true, columnType: wideText[database] },
  doc: { type: 'json' },
  trimmed: { type: new StringType({ trim: true }) },
  lower: { type: new TextType({ case: 'lower' }) },
  str: { type: 'string' },
  chars: { type: 'character', length: 5 },
  txt: { type: 'text' },
  level: { enum: true, items: ['low', 'high'] },
  num: { type: 'integer' },
  small: { type: 'smallint' },
  tiny: { type: 'tinyint' },
  medium: { type: 'mediumint', columnType: 'int' },
  big: { type: 'bigint' },
  sgl: { type: 'float' },
  dbl: { type: 'double' },
  amount: { type: 'decimal', precision: 20, scale: 5 },
  flag: { type: 'boolean' },
  uid: { type: 'uuid' },
  day: { type: 'date' },
  clock: { type: 'time' },
  at: { type: 'datetime' },
  bin: { type: 'blob' },
  picture: { type: new BlobType() },
})

const uid = '0b8f7a7e-6f0d-4a53-9b43-0d7b7a5f8f11'

const arrays: [string, TRow][] = [
  ['string[]', { tags: ['red', 'blue'] }],
  ['string[] without an item', { tags: [] }],
  ['string[] with a comma in a text', { tags: ['a,b', 'c'] }],
  ['string[] with one empty text', { tags: [''] }],
  ['string[] with two empty texts', { tags: ['', ''] }],
  ['string[] with quotes, backslashes, spaces and a line break', { tags: ['say "x"', 'back\\', ' x ', 'NULL', '{', 'a\nb'] }],
  ['number[]', { sizes: [1, -2.5, 1e21] }],
  ['number[] without an item', { sizes: [] }],
  ['an array of a text enum', { levels: ['low', 'a,b'] }],
  ['an array of a number enum', { ranks: [2, 1] }],
  ['an array of bigint', { keys: [5n, 9_007_199_254_740_993n] }],
  ['an array of decimal', { prices: ['1', '20'] }],
  ['an array of date', { days: ['2026-07-01', '2026-07-02'] }],
  ['an array of uuid', { uids: [uid] }],
]

const others: [string, TRow][] = [
  ['string[] with null', { tags: ['a', null] }],
  ['string[] with only null', { tags: [null] }],
  ['number[] with null', { sizes: [1, null] }],
  ['an array of boolean', { flags: [true, false] }],
  ['JSON from an object', { doc: { a: 'x"y\\', b: [1, null, { c: true }] } }],
  ['JSON from an array', { doc: [1, 'a', null] }],
  ['JSON from an empty array', { doc: [] }],
  ['JSON from true', { doc: true }],
  ['JSON from false', { doc: false }],
  ['JSON from zero', { doc: 0 }],
  ['JSON from a fraction', { doc: 1.5 }],
  ['JSON from NaN', { doc: Number.NaN }],
  ['a text that the type trims', { trimmed: ' a ' }],
  ['a text that the type writes in lower case', { lower: 'ABC' }],
  ['texts', { str: ' a ', chars: 'ab', txt: 'long', level: 'high' }],
  ['integers', { num: -5, small: 5, tiny: 5, medium: 5, big: 9_007_199_254_740_993n }],
  ['a bigint as text', { big: '9007199254740993' }],
  ['fractions', { sgl: 0.1, dbl: 0.1, amount: '12.34567' }],
  ['a boolean', { flag: true }],
  ['a uuid', { uid }],
  ['bytes', { bin: Buffer.from([0, 1, 255]) }],
]

const times: [string, TRow][] = [
  ['a Date', { at: new Date('2026-07-01T22:30:31.123Z') }],
  ['a date and a time as text', { day: '2026-07-01', clock: '10:11:12' }],
  ['JSON from a Date', { doc: new Date('2026-07-01T22:30:31.123Z') }],
]

const loginOf = (database: TDatabase): Record<string, string> => connectionConfig(database).connection as unknown as Record<string, string>

function initOrm(database: TDatabase): Promise<MikroORM> {
  const { host, port, user, password, database: dbName } = loginOf(database)
  const properties = Object.entries(propertiesOn(database)).map(([name, property]) => [name, { ...property, nullable: name !== 'id' }])
  const entity = new EntitySchema<any>({ class: TypedEntity, tableName: 'tm_typed', properties: Object.fromEntries(properties) as never })
  const common = { entities: [entity], host, port: Number(port), user, password, dbName, pool: { min: 0, max: 1 }, logger: () => undefined }
  return database === 'postgresql'
    ? PostgreSqlMikroORM.init(common)
    : MsSqlMikroORM.init({ ...common, driverOptions: { options: { trustServerCertificate: true } }, onCreateConnection: allowBulkLoad })
}

const factory = {
  acquire: async (): Promise<ITediousConnection> => await openTediousConnection(),
  release: (connection: ITediousConnection) => connection.close?.(),
}

const waysOf: Record<TDatabase, [string, IMikroBulkInsertStrategy | undefined, [string, TRow][]][]> = {
  postgresql: [
    ['COPY', undefined, times],
    ['batches', new KyselyChunkedBulkInsertStrategy(), times],
  ],
  mssql: [
    ['BulkLoad', undefined, times],
    ['batches', new KyselyChunkedBulkInsertStrategy(), times],
    ['BulkLoad on a connection of a factory, where tedious converts the times', new MssqlBulkLoadBulkInsertStrategy({ factory }), []],
  ],
}

describe.each(databases)('the types that MikroORM brings itself, on %s', (database) => {
  let orm: MikroORM
  let db: Knex

  beforeAll(async () => {
    db = knex(connectionConfig(database))
    await db.schema.dropTableIfExists('tm_typed')
    orm = await initOrm(database)
    await orm.schema.create()
  })

  beforeEach(() => db('tm_typed').truncate())

  afterAll(async () => {
    await orm.close(true)
    await db.schema.dropTableIfExists('tm_typed')
    await db.destroy()
  })

  function repository(bulkInsertStrategy?: IMikroBulkInsertStrategy): MikroRepository<BaseEntity, TRow, 'id'> {
    const mapper = new IdentityMapper<TRow>() as unknown as IMapper<TRow, BaseEntity>
    const scope = new MikroConnectionScope(orm.em.fork())
    const config = { entityClass: TypedEntity, conditionRegistry: registry(database), bulkInsertStrategy }
    return new MikroRepository<BaseEntity, TRow, 'id'>(scope, mapper, config)
  }

  async function storedTexts(columns: string[]): Promise<unknown[]> {
    const texts = columns.map((column) => {
      const readable = column === 'bin' && database === 'mssql' ? `convert(varchar(max), ${column}, 2)` : column
      return `cast(${readable} as ${database === 'mssql' ? 'nvarchar(max)' : 'text'}) as ${column}`
    })
    return db('tm_typed')
      .select(db.raw(texts.join(', ')))
      .orderBy('id')
  }

  describe.each(waysOf[database])('bulkInsert() with %s', (_way, strategy, comparedTimes) => {
    it.each([...arrays, ...others, ...comparedTimes])('stores %s as insertMany() does', async (_name, row) => {
      await repository().insertMany([{ ...row }])
      await repository(strategy).bulkInsert(sourceOf([{ ...row }]))

      const [inserted, bulkInserted] = await storedTexts(Object.keys(row))
      expect(Object.values(inserted as object)).not.toContain(null)
      expect(bulkInserted).toEqual(inserted)
    })

    it.each<[string, TRow]>([...arrays, ['string[] with letters of other alphabets', { tags: ['Ж', '漢字'] }]])(
      'findAll() gives %s back as it was given',
      async (_name, row) => {
        await repository(strategy).bulkInsert(sourceOf([{ ...row }]))

        const [found] = await repository().findAll()

        expect(found).toMatchObject(row)
      }
    )

    it.runIf(database === 'postgresql')('an array goes to the database as it is given, also with an item that its enum does not have', async () => {
      await repository(strategy).bulkInsert(sourceOf([{ ranks: [1] }, { ranks: [3] }]))

      expect(await storedTexts(['ranks'])).toEqual([{ ranks: '{1}' }, { ranks: '{3}' }])
    })

    it.runIf(database === 'mssql')('an item that the enum of an array does not have is refused, and nothing is saved', async () => {
      const error = await rejectionOf(repository(strategy).bulkInsert(sourceOf([{ ranks: [1] }, { ranks: [3] }])))

      expect(error.message).toContain('Invalid enum array items')
      expect(await storedTexts(['ranks'])).toEqual([])
    })

    it.runIf(database === 'mssql').each<[string, unknown]>([
      ['an object', { sku: 'a', count: 2 }],
      ['a Date', new Date('2026-07-01T22:30:31.123Z')],
      ['bytes', Buffer.from([1, 2])],
      ['an array', ['a', 'b']],
    ])('an array with %s in it is refused, because the column holds one text, and nothing is saved', async (_name, item) => {
      const error = await rejectionOf(repository(strategy).bulkInsert(sourceOf([{ tags: ['a'] }, { tags: ['a', null, item] }])))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(error.message).toBe('bulkInsert() cannot store the array in the field "tags": it holds an object. Declare the property as json.')
      expect(await storedTexts(['tags'])).toEqual([])
    })

    it.runIf(database === 'postgresql')('a text for a column of bytes is read by the database, and not stored letter by letter', async () => {
      await repository(strategy).bulkInsert(sourceOf([{ picture: String.raw`\x0102ff` }]))

      expect(await storedTexts(['picture'])).toEqual([{ picture: String.raw`\x0102ff` }])
    })

    it.runIf(database === 'mssql')('a text for a column of bytes is refused, and nothing is saved', async () => {
      await rejectionOf(repository(strategy).bulkInsert(sourceOf([{ picture: '0102ff' }])))

      expect(await storedTexts(['picture'])).toEqual([])
    })

    it('a conversion that the developer wrote does not run, also not for the items of an array', async () => {
      await repository(strategy).bulkInsert(sourceOf([{ cents: [1, 2], shouts: ['a', 'b'] }]))

      const expected = database === 'mssql' ? '1,2 a,b' : '{1,2} {a,b}'
      const [{ cents, shouts }] = (await storedTexts(['cents', 'shouts'])) as { cents: string; shouts: string }[]
      expect(`${cents} ${shouts}`).toBe(expected)
    })
  })

  it.runIf(database === 'postgresql')(
    'an array in an array, which insertMany() stores as a text with a comma, stays an array in an array',
    async () => {
      await repository().bulkInsert(
        sourceOf([
          {
            tags: [
              ['a', 'b'],
              ['c', 'd'],
            ],
          },
        ])
      )

      expect(await storedTexts(['tags'])).toEqual([{ tags: '{{a,b},{c,d}}' }])
    }
  )
})
