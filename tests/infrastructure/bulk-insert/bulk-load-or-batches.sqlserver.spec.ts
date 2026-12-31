import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper } from '../../../src'
import { KnexConnectionScope, KnexRepository } from '../../../src/knex'
import {
  IMssqlBulkLoadOptions,
  ITediousConnection,
  KyselyChunkedBulkInsertStrategy,
  KyselyMssqlSchemaInspector,
  MssqlBulkLoadBulkInsertStrategy,
  resolveMikroBulkInsertStrategy,
} from '../../../src/mikro'
import { isSqlServerConfigured, itemsStream, rejectionOf } from '../support/calls'
import { IEveryMssqlType, oddSql, openEveryMssqlType, tableSql } from '../support/everyMssqlType'
import { sourceOf, TRow } from '../support/everyType'
import { kyselyOf, registry } from '../support/streamTargets'
import { openTediousConnection } from '../support/tediousConnection'

const texts = (...list: string[]): TRow[] => list.map((txt) => ({ txt }))
const numbered = (count: number): TRow[] => Array.from({ length: count }, (_, num) => ({ txt: 'row', num }))
const loading = (bulkOptions: IMssqlBulkLoadOptions['bulkOptions']): MssqlBulkLoadBulkInsertStrategy =>
  new MssqlBulkLoadBulkInsertStrategy({ bulkOptions })
const allChecks = { checkConstraints: true, fireTriggers: true }
const batches = new KyselyChunkedBulkInsertStrategy()

function sentWith({ sent }: IEveryMssqlType): string[] {
  const inserts = sent.filter((sql) => /\binsert\b/.test(sql))
  return inserts.map((sql) => (sql.startsWith('insert bulk') ? 'BulkLoad' : 'INSERT'))
}

describe.skipIf(!isSqlServerConfigured())('how bulkInsert() of a MikroRepository sends its rows to SQL Server', () => {
  let library: IEveryMssqlType

  beforeAll(async () => {
    library = await openEveryMssqlType()
  })

  beforeEach(async () => {
    await library.db.raw(`drop table if exists mt_table; ${tableSql}`)
    library.sent.length = 0
  })

  afterAll(async () => {
    await library.close()
  })

  const saved = async (...columns: string[]): Promise<TRow[]> => (await library.db('mt_table').select(columns).orderBy('id')) as TRow[]
  const savedTexts = async (): Promise<unknown[]> => library.db('mt_table').pluck('txt').orderBy('id')
  const recreate = (sql: string): Promise<unknown> => library.db.raw(`drop table mt_table; ${sql}`)

  it('outside a transaction with one BulkLoad', async () => {
    expect(await library.table().bulkInsert(sourceOf(numbered(2500)))).toBe(2500)

    expect(sentWith(library)).toEqual(['BulkLoad'])
    expect(library.sent.find((sql) => sql.startsWith('insert bulk'))).toContain('([txt] nvarchar(4000), [num] nvarchar(4000))')
    expect(await library.db('mt_table').pluck('num').orderBy('id')).toEqual(numbered(2500).map(({ num }) => num))
  })

  it('into a table and a column whose names need brackets', async () => {
    await library.db.raw(`drop table if exists [mt odd]; ${oddSql}`)

    await library.odd().bulkInsert(sourceOf([{ lower: 'a' }, { lower: 'b' }]))

    expect(await library.db('mt odd').pluck('my order').orderBy('id')).toEqual(['a', 'b'])
    expect(sentWith(library)).toEqual(['BulkLoad'])
  })

  it('into a table whose name needs brackets on a connection of a factory', async () => {
    await library.db.raw(`drop table if exists [mt odd]; ${oddSql}`)
    const factory = { acquire: openTediousConnection, release: (connection: ITediousConnection) => connection.close?.() }

    await library.odd(new MssqlBulkLoadBulkInsertStrategy({ factory })).bulkInsert(sourceOf([{ lower: 'a' }, { lower: 'b' }]))

    expect(await library.db('mt odd').pluck('my order').orderBy('id')).toEqual(['a', 'b'])
    expect(sentWith(library)).toEqual([])
  })

  it('in a transaction with BulkLoad on its connection: the transaction sees the rows, its rollback takes them back, its commit saves them', async () => {
    const repository = library.table()
    const seen: { count?: number } = {}
    const failure = new Error('the callback failed')

    const error = await rejectionOf(
      library.scope.transaction(async () => {
        await repository.bulkInsert(sourceOf(texts('a', 'b')))
        seen.count = await repository.count()
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect(seen.count).toBe(2)
    expect(await savedTexts()).toEqual([])

    await library.scope.transaction(async () => {
      await repository.insert({ txt: 'before' })
      await library.scope.transaction(() => repository.bulkInsert(sourceOf(texts('a', 'b'))))
    })
    expect(await savedTexts()).toEqual(['before', 'a', 'b'])
    expect(sentWith(library)).toEqual(['BulkLoad', 'INSERT', 'BulkLoad'])
  })

  it('reads what it needs to know about the table once for a repository, or each time with cacheSchema: false', async () => {
    const cached = library.table()
    const fresh = library.table(new MssqlBulkLoadBulkInsertStrategy({ cacheSchema: false }))
    const reads = (): number => library.sent.filter((sql) => sql.includes('sys.columns')).length

    await cached.bulkInsert(sourceOf(texts('a')))
    await library.scope.transaction(() => cached.bulkInsert(sourceOf(texts('b'))))
    expect(reads()).toBe(1)

    await fresh.bulkInsert(sourceOf(texts('c')))
    await fresh.bulkInsert(sourceOf(texts('d')))
    expect(reads()).toBe(3)
    expect(await savedTexts()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('undefined in every row gives the default of the column, and null stays NULL', async () => {
    await library.table().bulkInsert(sourceOf([{ txt: 'a', dflt: undefined, other: null }]))

    expect(await saved('txt', 'dflt', 'other')).toEqual([{ txt: 'a', dflt: 'of the column', other: null }])
  })

  describe('an identity column', () => {
    it.each([
      ['BulkLoad', undefined],
      ['INSERT', batches],
    ])('null and undefined mean that SQL Server gives the id, with %s', async (way, strategy) => {
      const rows = [
        { id: null, txt: 'a' },
        { id: undefined, txt: 'b' },
      ]

      await library.table(strategy).bulkInsert(sourceOf(rows))

      expect(await saved('id', 'txt')).toEqual([
        { id: 1, txt: 'a' },
        { id: 2, txt: 'b' },
      ])
      expect(sentWith(library)).toEqual([way])
    })

    it.each<[string, TRow[]]>([
      ['the first row', [{ id: 50, txt: 'a' }]],
      [
        'a later row',
        [
          { id: null, txt: 'a' },
          { id: 50, txt: 'b' },
        ],
      ],
    ])('a value for it in %s is not lost: the call fails and names the column, nothing is saved, the next insert works', async (_where, rows) => {
      for (const strategy of [undefined, loading({ keepNulls: false })]) {
        const error = await rejectionOf(library.table(strategy).bulkInsert(sourceOf(rows)))

        expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
        expect(error.message).toContain('"id"')
        expect(error.message).not.toContain('50')
      }
      expect(await savedTexts()).toEqual([])
      expect(await library.table().bulkInsert(sourceOf(texts('next')))).toBe(1)
    })

    it('in batches it is the error of SQL Server', async () => {
      expect(await rejectionOf(library.table(batches).bulkInsert(sourceOf([{ id: 50, txt: 'a' }])))).toMatchObject({ number: 544 })
      expect(await savedTexts()).toEqual([])
    })
  })

  it('an INSERT trigger, a CHECK constraint and a foreign key count only with bulkOptions', async () => {
    await library.db.raw(`
      drop table if exists mt_log; create table mt_log (txt nvarchar(20));
      alter table mt_table add constraint mt_parent foreign key (num) references mt_table (id), constraint mt_check check (txt <> 'bad')
    `)
    await library.db.raw('create trigger mt_log_texts on mt_table after insert as insert into mt_log select txt from inserted')
    try {
      await library.table().bulkInsert(sourceOf([{ txt: 'bad', num: 999_999 }]))
      expect(await savedTexts()).toEqual(['bad'])
      expect(await library.db('mt_log').pluck('txt')).toEqual([])

      const strict = library.table(loading(allChecks))
      await strict.bulkInsert(sourceOf(texts('good')))
      expect((await rejectionOf(strict.bulkInsert(sourceOf(texts('bad'))))).message).toContain('mt_check')
      expect((await rejectionOf(strict.bulkInsert(sourceOf([{ txt: 'a', num: 999_999 }])))).message).toContain('mt_parent')
      expect(await library.db('mt_log').pluck('txt')).toEqual(['good'])
      expect(await savedTexts()).toEqual(['bad', 'good'])
      expect(new Set(sentWith(library))).toEqual(new Set(['BulkLoad']))
    } finally {
      await library.db.raw('drop table mt_log')
    }
  })

  it('a temporal table, a computed column and a rowversion get what the server puts there', async () => {
    await recreate(`
      create table mt_table (
        id int identity primary key, txt nvarchar(20) not null, num as len(txt), other rowversion,
        valid_from datetime2 generated always as row start hidden not null, valid_to datetime2 generated always as row end hidden not null,
        period for system_time (valid_from, valid_to)
      ) with (system_versioning = on (history_table = dbo.mt_history))
    `)
    try {
      await library.table().bulkInsert(sourceOf(texts('a', 'four')))

      expect(await saved('txt', 'num')).toEqual([
        { txt: 'a', num: 1 },
        { txt: 'four', num: 4 },
      ])
    } finally {
      await library.db.raw('alter table mt_table set (system_versioning = off); drop table mt_history')
    }
  })

  it.each([
    ['a computed column', 'num as len(txt)', { num: 7 }, 271],
    ['a rowversion', 'other rowversion', { other: 'x' }, 273],
    ['an xml column that is no XML', 'other xml', { other: '<a>' }, 9400],
  ])('a value for %s: SQL Server refuses it, nothing is saved, and the next insert works', async (_what, column, value, number) => {
    await recreate(`create table mt_table (id int identity primary key, txt nvarchar(20), ${column})`)

    expect(await rejectionOf(library.table().bulkInsert(sourceOf([{ txt: 'a', ...value }])))).toMatchObject({ number })

    expect(await library.table().bulkInsert(sourceOf(texts('next')))).toBe(1)
    expect(await savedTexts()).toEqual(['next'])
  })

  it.each([
    ['xml', '<a>Ж</a>', '<a>Ж</a>'],
    ['geography', 'POINT(1 2)', 'POINT (1 2)'],
    ['hierarchyid', '/1/', '/1/'],
    ['sql_variant', 'text', 'text'],
    ['ntext', 'x'.repeat(5000), 'x'.repeat(5000)],
  ])('into a column of the type %s with BulkLoad', async (type, given, expected) => {
    await recreate(`create table mt_table (id int identity primary key, txt ${type})`)

    await library.table().bulkInsert(sourceOf(texts(given)))

    const [{ txt }] = await library.db.raw<TRow[]>(
      `select ${/geo|hier/.test(type) ? 'txt.ToString()' : 'cast(txt as nvarchar(max))'} as txt from mt_table`
    )
    expect(txt).toBe(expected)
    expect(sentWith(library)).toEqual(['BulkLoad'])
  })

  it('a view of several tables: SQL Server refuses BulkLoad', async () => {
    await library.db.raw('drop table if exists mt_base, mt_more')
    await recreate('create table mt_base (id int, txt nvarchar(20)); create table mt_more (id int, num int)')
    await library.db.raw('create view mt_table as select b.id, b.txt, m.num from mt_base b join mt_more m on m.id = b.id')
    try {
      expect(await rejectionOf(library.table().bulkInsert(sourceOf([{ txt: 'a', num: 1 }])))).toMatchObject({ number: 4405 })
      expect(await library.db('mt_base').pluck('txt')).toEqual([])
    } finally {
      await library.db.raw('drop view mt_table; drop table mt_base, mt_more')
    }
  })

  it('a table that does not exist: the error names it', async () => {
    await library.db.raw('drop table mt_table')
    try {
      expect((await rejectionOf(library.table().bulkInsert(sourceOf(texts('a'))))).message).toContain('mt_table')
    } finally {
      await library.db.raw(tableSql)
    }
  })

  it('in batches with at most 500 parameters for a statement, because more of them make each row slower', async () => {
    expect(await library.table(batches).bulkInsert(sourceOf(numbered(1100)))).toBe(1100)

    expect(sentWith(library)).toEqual(Array(5).fill('INSERT'))
    expect(await library.db('mt_table').pluck('num').orderBy('id')).toEqual(numbered(1100).map(({ num }) => num))
  })

  it('with BulkLoad when the strategy is called without a repository', async () => {
    await recreate('create table mt_table (id int identity primary key, num int, made datetime2)')
    const made = new Date('2026-07-01T22:30:31.123Z')

    const count = await new MssqlBulkLoadBulkInsertStrategy().execute({
      table: 'mt_table',
      objectToDBmapping: { num: 'num', at: 'made' },
      kysely: kyselyOf(library.scope),
      isInTransaction: false,
      stream: itemsStream([
        { num: 1, at: made },
        { num: 2, at: null },
      ]),
    })

    expect(count).toBe(2)
    expect(await saved('num', 'made')).toEqual([
      { num: 1, made },
      { num: 2, made: null },
    ])
    expect(sentWith(library)).toEqual(['BulkLoad'])
  })

  it('resolveMikroBulkInsertStrategy() gives BulkLoad, with and without a factory', () => {
    const kysely = kyselyOf(library.scope)
    const mssqlFactory = { acquire: () => Promise.reject(new Error('not asked')), release: () => undefined }

    expect(resolveMikroBulkInsertStrategy({ kysely })).toBeInstanceOf(MssqlBulkLoadBulkInsertStrategy)
    expect(resolveMikroBulkInsertStrategy({ kysely, mssqlFactory })).toBeInstanceOf(MssqlBulkLoadBulkInsertStrategy)
  })
})

describe.skipIf(!isSqlServerConfigured())('bulkInsert() of a MikroRepository for a user who may only read and insert', () => {
  const name = 'mt_other'
  const login = { database: name, user: 'mt_login', password: `Own_${randomUUID()}` }
  let admin: IEveryMssqlType
  let owner: IEveryMssqlType
  let library: IEveryMssqlType

  beforeAll(async () => {
    admin = await openEveryMssqlType()
    await admin.db.raw(`drop database if exists ${name}; if suser_id('${login.user}') is not null drop login ${login.user}`)
    await admin.db.raw(`create database ${name} collate Latin1_General_100_CS_AS`)
    owner = await openEveryMssqlType({ database: name })
    await owner.db.raw(`create login ${login.user} with password = '${login.password}'`)
    await owner.db.raw('create schema of_user')
    await owner.db.raw(`create user ${login.user} for login ${login.user} with default_schema = of_user; grant select, insert to ${login.user}`)
  })

  beforeEach(async () => {
    await owner.db.raw(
      'drop table if exists of_user.mt_table; create table of_user.mt_table (id int identity primary key, txt nvarchar(20), own int)'
    )
    library = await openEveryMssqlType({ ...login, keepsTables: true })
  })

  afterEach(async () => {
    await library.close()
  })

  afterAll(async () => {
    await owner.close()
    await admin.db.raw(`alter database ${name} set single_user with rollback immediate`)
    await admin.db.raw(`drop database ${name}; drop login ${login.user}`)
    await admin.close()
  })

  const savedTexts = async (): Promise<unknown[]> => owner.db('of_user.mt_table').pluck('txt').orderBy('id')

  const knexOdd = (): KnexRepository<TRow, TRow> => {
    const config = { table: '[mt odd]', conditionRegistry: registry('mssql') }
    return new KnexRepository<TRow, TRow>(new KnexConnectionScope(owner.db), new IdentityMapper<TRow>(), config)
  }

  it.each<[string, string, string, () => Pick<KnexRepository<TRow, TRow>, 'bulkInsert'>]>([
    ['MikroRepository', 'lower', 'upper', () => owner.odd()],
    ['KnexRepository', 'my order', 'My Order', knexOdd],
  ])('two columns whose names differ only in case each get their own value with BulkLoad, %s', async (_repository, lower, upper, open) => {
    await owner.db.raw(`drop table if exists [mt odd]; ${oddSql}; alter table [mt odd] add [My Order] nvarchar(20)`)

    await open().bulkInsert(sourceOf([{ [lower]: 'of lower', [upper]: 'of upper' }]))
    await open().bulkInsert(sourceOf([{ [lower]: 'only lower' }]))

    expect(await owner.db('mt odd').select('my order', 'My Order').orderBy('id')).toEqual([
      { 'my order': 'of lower', 'My Order': 'of upper' },
      { 'my order': 'only lower', 'My Order': null },
    ])
  })

  it('a name without a schema is the table of the schema of the user, for insert(), bulkInsert() and the inspector', async () => {
    await library.table().insert({ txt: 'insert' })
    await library.table().bulkInsert(sourceOf(texts('bulk')))
    const columns = await new KyselyMssqlSchemaInspector(kyselyOf(library.scope)).inspect('mt_table')

    expect(await savedTexts()).toEqual(['insert', 'bulk'])
    expect(await owner.db('dbo.mt_table').pluck('txt')).toEqual([])
    expect(sentWith(library)).toEqual(['INSERT', 'BulkLoad'])
    expect(columns.map((column) => column.name)).toEqual(['id', 'txt', 'own'])
  })

  it.each([
    ['a CHECK constraint', "alter table of_user.mt_table add check (txt <> 'bad')"],
    ['an INSERT trigger', 'create trigger of_user.mt_trigger on of_user.mt_table after insert as return'],
  ])('a table with %s: SQL Server refuses BulkLoad, which switches it off, to a user without the right ALTER', async (_what, sql) => {
    await owner.db.raw(sql)

    expect(await rejectionOf(library.table().bulkInsert(sourceOf(texts('a'))))).toMatchObject({ number: 5304 })
    expect(await savedTexts()).toEqual([])

    await library.table(batches).bulkInsert(sourceOf(texts('b')))
    await library.table(loading(allChecks)).bulkInsert(sourceOf(texts('c')))
    expect(await savedTexts()).toEqual(['b', 'c'])
  })

  it('a table with row level security: SQL Server applies the policy to BulkLoad too, and refuses a row that it does not let in', async () => {
    await owner.db.raw(`
      create function of_user.only_mine (@txt nvarchar(20)) returns table with schemabinding as return select 1 as ok where @txt like 'mine%'
    `)
    await owner.db.raw('create security policy of_user.mine add block predicate of_user.only_mine(txt) on of_user.mt_table after insert')
    try {
      expect(await rejectionOf(library.table().bulkInsert(sourceOf(texts('mine 1', 'of another'))))).toMatchObject({ number: 33504 })
      expect(await savedTexts()).toEqual([])

      await library.table().bulkInsert(sourceOf(texts('mine 2')))
      expect(await savedTexts()).toEqual(['mine 2'])
      expect(sentWith(library)).toEqual(['BulkLoad', 'BulkLoad'])
    } finally {
      await owner.db.raw('drop security policy of_user.mine')
      await owner.db.raw('drop function of_user.only_mine')
    }
  })
})
