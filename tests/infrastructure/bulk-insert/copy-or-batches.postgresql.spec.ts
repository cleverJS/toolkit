import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IRepository } from '../../../src'
import { FallbackBulkInsertStrategy } from '../../../src/knex'
import {
  IMikroBulkInsertContext,
  IMikroBulkInsertStrategy,
  KyselyChunkedBulkInsertStrategy,
  MikroRepository,
  PostgresCopyBulkInsertStrategy,
  resolveMikroBulkInsertStrategy,
} from '../../../src/mikro'
import { drain, rejectionOf } from '../support/calls'
import { EveryTypeEntity, IEveryType, mappers, openEveryType, sourceOf, TRow } from '../support/everyType'
import { kyselyOf, registry } from '../support/streamTargets'

type TTransaction = <T>(fn: () => Promise<T>) => Promise<T>

interface ISide {
  repository: IRepository<TRow, 'id'>
  inBatches: IRepository<TRow, 'id'>
  transaction: TTransaction
  execute: (sql: string) => Promise<unknown>
}

const sides: [string, (library: IEveryType) => ISide][] = [
  [
    'MikroRepository',
    (library) => ({
      repository: library.mikro(),
      inBatches: library.mikro(undefined, new KyselyChunkedBulkInsertStrategy()),
      transaction: (fn) => library.scope.transaction(fn),
      execute: (sql) => {
        const em = library.scope.getConnection()
        return em.getConnection().execute(sql, [], 'all', em.getTransactionContext())
      },
    }),
  ],
  [
    'KnexRepository',
    (library) => ({
      repository: library.knex(),
      inBatches: library.knex(undefined, new FallbackBulkInsertStrategy()),
      transaction: (fn) => library.knexScope.transaction(fn),
      execute: async (sql) => {
        await library.knexScope.getConnection().raw(sql)
      },
    }),
  ],
]

const rows = (...texts: string[]): TRow[] => texts.map((txt) => ({ txt }))

describe.each(sides)('how bulkInsert() of a %s sends its rows to PostgreSQL', (_name, sideOf) => {
  let library: IEveryType
  let side: ISide

  beforeAll(async () => {
    library = await openEveryType()
    await library.db.raw(`
      drop role if exists et_tenant;
      create role et_tenant;
      grant all on et_rows, et_rows_id_seq to et_tenant;
      create policy own_rows on et_rows using (txt like 'mine%') with check (txt like 'mine%');
    `)
  })

  beforeEach(async () => {
    await library.empty()
    side = sideOf(library)
  })

  afterAll(async () => {
    await library.db.raw('drop owned by et_tenant; drop role et_tenant')
    await library.close()
  })

  function sentKinds(): string[] {
    const kinds = library.sent.map((sql) => /^(copy|insert)\b/i.exec(sql)?.[1].toLowerCase())
    return kinds.filter((kind) => kind !== undefined)
  }

  function catalogReads(): number {
    return library.sent.filter((sql) => sql.includes('pg_attribute')).length
  }

  async function savedTexts(): Promise<unknown[]> {
    return library.db('et_rows').pluck('txt').orderBy('id')
  }

  it('outside a transaction with COPY, which names only the fields of the rows', async () => {
    expect(
      await side.repository.bulkInsert(
        sourceOf([
          { txt: 'a', dflt: undefined },
          { txt: 'b', dflt: undefined },
        ])
      )
    ).toBe(2)

    expect(sentKinds()).toEqual(['copy'])
    const copy = library.sent.find((sql) => /^copy/i.test(sql)) ?? ''
    expect(copy.slice(0, copy.indexOf(' FROM')).match(/"\w+"/g)).toEqual(['"et_rows"', '"txt"', '"dflt"'])
    expect(await savedTexts()).toEqual(['a', 'b'])
  })

  it('in a transaction with COPY on its connection: the transaction sees the rows, and its rollback takes them back', async () => {
    const seen: { count?: number } = {}
    const failure = new Error('the callback failed')

    const error = await rejectionOf(
      side.transaction(async () => {
        await side.repository.bulkInsert(sourceOf(rows('a', 'b')))
        seen.count = await side.repository.count()
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect(seen.count).toBe(2)
    expect(sentKinds()).toEqual(['copy'])
    expect(await savedTexts()).toEqual([])
  })

  it('and reads what it needs to know about the table once for a repository, in a transaction on its connection', async () => {
    await side.transaction(async () => {
      await side.execute(`
        create temp table et_rows
        (id serial, txt text, dflt text default 'of the temporary table', initial text, made timestamptz, mark text, total int) on commit drop
      `)
      await side.repository.bulkInsert(
        sourceOf([
          { txt: 'a', dflt: 'given' },
          { txt: 'b', dflt: undefined },
        ])
      )
      const saved = await side.repository.findPartial({ select: ['txt', 'dflt'], sort: { id: 'asc' } })
      expect(saved.map(({ dflt }) => dflt)).toEqual(['given', 'of the temporary table'])
    })
    await side.repository.bulkInsert(sourceOf(rows('c')))
    await side.repository.bulkInsert(sourceOf(rows('d')))

    expect(catalogReads()).toBe(1)
    expect(sentKinds()).toEqual(['copy', 'copy', 'copy'])
    expect(await savedTexts()).toEqual(['c', 'd'])
  })

  it('a table with row level security: PostgreSQL refuses COPY to a role that it counts for, and the batches save its rows', async () => {
    const asTenant = (repository: IRepository<TRow, 'id'>, ...texts: string[]): Promise<number> =>
      side.transaction(async () => {
        await side.execute('set local role et_tenant')
        return repository.bulkInsert(sourceOf(rows(...texts)))
      })
    await library.db.raw('alter table et_rows enable row level security')
    try {
      expect(await rejectionOf(asTenant(side.repository, 'mine 1'))).toMatchObject({ code: '0A000' })
      expect(sentKinds()).toEqual(['copy'])
      expect(await savedTexts()).toEqual([])

      expect(await asTenant(side.inBatches, 'mine 1', 'mine 2')).toBe(2)
      expect((await rejectionOf(asTenant(side.inBatches, 'of another'))).message).toContain('violates row-level security policy')
      expect(await savedTexts()).toEqual(['mine 1', 'mine 2'])
    } finally {
      await library.db.raw('alter table et_rows disable row level security')
    }
  })

  it('a view: PostgreSQL refuses COPY, and the batches save the rows', async () => {
    await library.db.raw('alter table et_rows rename to et_base; create view et_rows as select * from et_base')
    try {
      expect(await rejectionOf(side.repository.bulkInsert(sourceOf(rows('a'))))).toMatchObject({ code: '42809' })
      expect(await savedTexts()).toEqual([])

      expect(await side.inBatches.bulkInsert(sourceOf(rows('b', 'c')))).toBe(2)
      expect(await savedTexts()).toEqual(['b', 'c'])
    } finally {
      await library.db.raw('drop view et_rows; alter table et_base rename to et_rows')
    }
    expect(sentKinds()).toEqual(['copy', 'insert'])
  })

  it('a value for a generated column: PostgreSQL refuses it, and the next insert works', async () => {
    expect(await rejectionOf(side.repository.bulkInsert(sourceOf([{ txt: 'a', total: 7 }])))).toMatchObject({ code: '42P10' })

    expect(await side.repository.bulkInsert(sourceOf(rows('b')))).toBe(1)
    expect(await savedTexts()).toEqual(['b'])
  })

  it('a partitioned table with COPY', async () => {
    await library.db.raw(`
      alter table et_rows rename to et_base;
      create table et_rows (id serial, txt text) partition by list (txt);
      create table et_part partition of et_rows default;
    `)
    try {
      expect(await side.repository.bulkInsert(sourceOf(rows('c')))).toBe(1)
      expect(await savedTexts()).toEqual(['c'])
    } finally {
      await library.db.raw('drop table et_rows; alter table et_base rename to et_rows')
    }
    expect(sentKinds()).toEqual(['copy'])
  })

  it('a table that does not exist: the caller gets the error of PostgreSQL', async () => {
    await library.db.raw('alter table et_rows rename to et_base')
    try {
      expect(await rejectionOf(side.repository.bulkInsert(sourceOf(rows('a'))))).toMatchObject({ code: '42P01' })
    } finally {
      await library.db.raw('alter table et_base rename to et_rows')
    }
  })
})

describe('bulkInsert() with COPY into columns that get their default from somewhere else', () => {
  let library: IEveryType

  beforeAll(async () => {
    library = await openEveryType()
    await library.db.raw(`
      create domain et_word as text default 'from the domain';
      create table et_words (id int generated by default as identity, word et_word, txt text);
    `)
  })

  afterAll(async () => {
    await library.db.raw('drop table et_words; drop domain et_word')
    await library.close()
  })

  it('an identity column and a domain with a default are filled where the value is undefined', async () => {
    await library.knex('et_words').bulkInsert(
      sourceOf([
        { id: 50, word: 'given', txt: 'a' },
        { id: undefined, word: undefined, txt: 'b' },
      ])
    )

    const saved = await library.db('et_words').select('id', 'word').orderBy('txt')
    expect(saved).toEqual([
      { id: 50, word: 'given' },
      { id: 1, word: 'from the domain' },
    ])
  })
})

describe('the bulk insert strategy of a MikroRepository on PostgreSQL', () => {
  let library: IEveryType

  beforeAll(async () => {
    library = await openEveryType()
  })

  beforeEach(async () => {
    await library.empty()
  })

  afterAll(async () => {
    await library.close()
  })

  const ofTheToolkit: [string, IMikroBulkInsertStrategy][] = [
    ['PostgresCopyBulkInsertStrategy', new PostgresCopyBulkInsertStrategy()],
    ['KyselyChunkedBulkInsertStrategy', new KyselyChunkedBulkInsertStrategy()],
  ]

  it('a strategy given in the configuration wins, and gets the rows of the mapper as they are', async () => {
    const seen: { rows?: unknown[]; context?: Partial<IMikroBulkInsertContext> } = {}
    const own: IMikroBulkInsertStrategy = {
      execute: async ({ stream, objectToDBmapping, table, isInTransaction }) => {
        seen.context = { objectToDBmapping, table, isInTransaction }
        seen.rows = await drain(stream)
        return 40
      },
    }
    const at = new Date()
    const given = { id: 5, ts: at, docb: [1], home: 7 }

    expect(await library.mikro(undefined, own).bulkInsert(sourceOf([given]))).toBe(40)

    expect(seen.rows).toEqual([given])
    expect(seen.context).toEqual({
      objectToDBmapping: { id: 'id', ts: 'ts', docb: 'docb', home: 'home_id' },
      table: 'et_rows',
      isInTransaction: false,
    })
  })

  it.each(ofTheToolkit)('%s fills one table: a new related object and a filled collection are errors of PostgreSQL', async (_name, strategy) => {
    const newHouse = await rejectionOf(library.mikro(undefined, strategy).bulkInsert(sourceOf([{ txt: 'a', home: { id: 8 } }])))
    const ofHouse = await rejectionOf(library.houses(strategy).bulkInsert(sourceOf([{ id: 8, rows: [{ txt: 'b' }] }])))

    expect(newHouse).toMatchObject({ code: '22P02' })
    expect(ofHouse).toMatchObject({ code: '42703' })
    expect(await library.saved()).toEqual([])
    expect(await library.db('et_houses').pluck('id')).toEqual([7])
  })

  describe('rows for another table than the one of the entity', () => {
    class CopiesRepository extends MikroRepository<EveryTypeEntity, TRow, 'id'> {
      protected override getTable(): string {
        return 'et_copies'
      }
    }

    beforeEach(async () => {
      await library.db.raw('create table et_copies (like et_rows including defaults)')
    })

    afterEach(async () => {
      await library.db.raw('drop table et_copies')
    })

    it.each(ofTheToolkit)('a repository class that names it in getTable() writes there, %s', async (_name, bulkInsertStrategy) => {
      const config = { entityClass: EveryTypeEntity, conditionRegistry: registry('postgresql'), bulkInsertStrategy }

      await new CopiesRepository(library.scope, mappers[0][1](), config).bulkInsert(sourceOf(rows('a', 'b')))

      expect(await library.db('et_copies').pluck('txt').orderBy('id')).toEqual(['a', 'b'])
      expect(await library.saved()).toEqual([])
    })

    it.each(ofTheToolkit)('a strategy of your own hands them to %s with that table and fewer columns', async (_name, next) => {
      const own: IMikroBulkInsertStrategy = {
        execute: (context) => next.execute({ ...context, table: 'et_copies', objectToDBmapping: { txt: 'txt' } }),
      }

      expect(await library.mikro(undefined, own).bulkInsert(sourceOf([{ txt: 'a', dflt: 'given' }]))).toBe(1)

      expect(await library.db('et_copies').select('txt', 'dflt')).toEqual([{ txt: 'a', dflt: 'from the column' }])
      expect(await library.saved()).toEqual([])
    })
  })

  it('resolveMikroBulkInsertStrategy() gives COPY without a pool', () => {
    expect(resolveMikroBulkInsertStrategy({ kysely: kyselyOf(library.scope) })).toBeInstanceOf(PostgresCopyBulkInsertStrategy)
  })
})
