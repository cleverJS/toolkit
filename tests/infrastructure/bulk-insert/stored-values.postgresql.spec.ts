import { raw } from '@mikro-orm/core'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { KyselyChunkedBulkInsertStrategy } from '../../../src/mikro'
import { rejectionOf } from '../support/calls'
import { IEveryType, MADE_AT, mappers, openEveryType, sourceOf, TRow } from '../support/everyType'

const at = new Date('2026-07-01T22:30:00.123Z')
const uid = '0b8f7a7e-6f0d-4a53-9b43-0d7b7a5f8f11'

const values: [string, TRow[]][] = [
  ['bytea from a Buffer', [{ bin: Buffer.from([0, 1, 92, 255]) }]],
  ['bytea from an empty Buffer', [{ bin: Buffer.alloc(0) }]],
  ['bytea from a part of a larger Uint8Array', [{ bytes: new Uint8Array([9, 0, 1, 255, 9]).subarray(1, 4) }]],
  ['text[]', [{ texts: ['a', 'b,c', '"q"', '', 'NULL', 'back\\slash', ' x ', '{', 'tab\there'] }]],
  ['text[] without an element', [{ texts: [] }]],
  ['int[]', [{ nums: [1, -2] }]],
  ['json from an object', [{ doc: { a: 'x"y\t\\', b: [1, null] } }]],
  ['jsonb from an object', [{ docb: { a: 'x"y\t\\', b: [1, null] } }]],
  ['jsonb from an object with a function toSQL(), which is no SQL', [{ docb: { a: 1, toSQL: () => 'x' } }]],
  ['timestamp from a Date', [{ ts: at }]],
  ['timestamptz from a Date', [{ tstz: at }]],
  ['date from a Date', [{ day: at }]],
  ['date from a text', [{ day: '2026-07-01' }]],
  ['numeric from a text', [{ amount: '12.50' }]],
  ['numeric from a number', [{ amount: 0.1 }]],
  ['numeric from a number and a text', [{ amount: 1.5 }, { amount: '2.25' }]],
  ['bigint beyond 2^53', [{ big: 9007199254740993n }]],
  ['bigint from a text', [{ big: '9007199254740993' }]],
  ['boolean', [{ flag: true }, { flag: false }]],
  ['uuid', [{ uid }]],
  ['enum', [{ level: 'high' }]],
  ['an empty string', [{ txt: '' }]],
  ['a text with tab, quote, newline, carriage return and backslash', [{ txt: 'tab\tquote"\nline\r\nback\\slash\\n' }]],
  ['a text that means something to COPY', ['\\.', '\\N', 'NULL', 'd', 'default', '\\D', '"', ' x '].map((txt) => ({ txt }))],
  ['a text beyond ASCII', [{ txt: 'Привет, žluťoučký 😀' }]],
  ['a text of 200,000 characters', [{ txt: 'é'.repeat(200_000) }, { txt: 'next' }]],
  ['null', [{ txt: null, dflt: null, docb: null, bin: null }]],
  ['null alone in the row', [{ txt: null }, { txt: 'next' }, { txt: null }]],
  [
    'undefined',
    [
      { txt: 'x', dflt: undefined },
      { txt: undefined, dflt: 'given' },
      { txt: 'y', dflt: undefined },
    ],
  ],
  [
    'the id of an autoincrement key',
    [
      { id: 500, txt: 'x' },
      { id: undefined, txt: 'y' },
    ],
  ],
]

const jsonTexts: [string, TRow[]][] = [
  ['json from a text', [{ doc: '{"a":1}' }]],
  ['jsonb from a text', [{ docb: '"text"' }]],
]

const valuesOfEntities: [string, TRow[]][] = [
  ['json from an array', [{ doc: [1, { b: 2 }] }]],
  ['jsonb from an array', [{ docb: [1, { b: 2 }] }]],
  ['jsonb from an empty array', [{ docb: [] }]],
  [
    'null for an autoincrement key',
    [
      { id: null, txt: 'x' },
      { id: 500, txt: 'y' },
    ],
  ],
  ['a relation as key', [{ home: 7 }, { home: null }, { home: 7 }]],
]

const timeZone = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'Europe/Ljubljana'
})

afterAll(() => {
  if (timeZone === undefined) {
    delete process.env.TZ
  } else {
    process.env.TZ = timeZone
  }
})

const strategies: [string, KyselyChunkedBulkInsertStrategy | undefined][] = [
  ['COPY', undefined],
  ['batches', new KyselyChunkedBulkInsertStrategy()],
]

describe('MikroORM that does not force UTC', () => {
  let library: IEveryType

  beforeAll(async () => {
    library = await openEveryType({ forceUtcTimezone: false })
  })

  beforeEach(async () => {
    await library.empty()
  })

  afterAll(async () => {
    await library.close()
  })

  it.each(strategies)('bulkInsert() stores a Date in the time zone of the process, as insert() does, with %s', async (_way, strategy) => {
    const row = { ts: at, tstz: at, day: at }
    await library.mikro().insert({ ...row })
    await library.mikro(undefined, strategy).bulkInsert(sourceOf([{ ...row }]))

    const [inserted, bulkInserted] = (await library.db('et_rows').select(library.db.raw('ts::text, tstz::text, day::text')).orderBy('id')) as TRow[]
    expect(inserted.ts).toBe('2026-07-02 00:30:00.123')
    expect(bulkInserted).toEqual(inserted)
  })
})

describe('the values that bulkInsert() stores on PostgreSQL, in a time zone other than UTC', () => {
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

  async function savedBy(insert: () => Promise<unknown>): Promise<string[]> {
    await library.empty()
    await insert()
    return library.saved()
  }

  async function eachInserted(repository: { insert: (row: TRow) => Promise<unknown> }, rows: TRow[]): Promise<string[]> {
    return savedBy(async () => {
      for (const row of rows) {
        await repository.insert({ ...row })
      }
    })
  }

  function copies(rows: TRow[]): TRow[] {
    return rows.map((row) => ({ ...row }))
  }

  it('the process is not in UTC, so a difference of time zones shows', () => {
    expect(at.getTimezoneOffset()).toBe(-120)
  })

  describe.each(strategies)('MikroRepository with %s', (_way, strategy) => {
    it.each([...values, ...valuesOfEntities])('%s, the same as with insert()', async (_name, rows) => {
      const repository = library.mikro(undefined, strategy)
      const full = rows.map((row) => ({ made: MADE_AT, initial: 'given', ...row }))

      const inserted = await eachInserted(repository, full)
      const bulkInserted = await savedBy(() => repository.bulkInsert(sourceOf(copies(full))))

      expect(inserted).toHaveLength(rows.length)
      expect(bulkInserted).toEqual(inserted)
    })

    it.each(mappers)('the rows go as %s returned them: no custom type, no onCreate and no default of the entity', async (_mapper, mapper) => {
      const row = { txt: 'to mark', shout: 'a', stars: '3', docb: '{"a":1}', home: 7 }

      await library.mikro(mapper(), strategy).bulkInsert(sourceOf([row]))

      const columns = ['txt', 'shout', 'stars', 'docb', 'home_id', 'initial', 'made', 'mark', 'dflt']
      const { home, ...given } = row
      const filled = { initial: null, made: null, mark: null, dflt: 'from the column' }
      expect(await library.db('et_rows').select(columns)).toEqual([{ ...given, docb: { a: 1 }, home_id: 7, ...filled }])
    })

    it('raw() of MikroORM as a value is refused, and nothing is saved', async () => {
      const error = await rejectionOf(library.mikro(undefined, strategy).bulkInsert(sourceOf([{ txt: 'a' }, { txt: raw("upper('secret')") }])))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(error.message).toContain('cannot run the SQL fragment in the field "txt"')
      expect(error.message).not.toContain('secret')
      expect(await library.saved()).toEqual([])
    })
  })

  it('sql of Kysely as a value is refused with COPY, which cannot run it, and is run in batches', async () => {
    const rows = (): TRow[] => [
      { txt: 'a', docb: null },
      { txt: sql`upper('secret')`, docb: sql`'[1]'::jsonb` },
    ]

    const error = await rejectionOf(library.mikro().bulkInsert(sourceOf(rows())))

    expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
    expect(error.message).toContain('cannot run the SQL fragment in the field "txt"')
    expect(error.message).not.toContain('secret')
    expect(await library.saved()).toEqual([])

    await library.mikro(undefined, new KyselyChunkedBulkInsertStrategy()).bulkInsert(sourceOf(rows()))
    expect(await library.db('et_rows').select('txt', 'docb').orderBy('id')).toEqual([
      { txt: 'a', docb: null },
      { txt: 'SECRET', docb: [1] },
    ])
  })

  it('raw() of Knex as a value fails with COPY, and nothing is saved', async () => {
    const error = await rejectionOf(library.knex().bulkInsert(sourceOf([{ txt: 'a' }, { txt: library.db.raw('upper(?)', ['secret']) }])))

    expect(error.message).toContain('Converting circular structure to JSON')
    expect(error.message).not.toContain('secret')
    expect(await library.saved()).toEqual([])
  })

  describe('KnexRepository', () => {
    it.each([...values, ...jsonTexts])('%s, the same as with insert()', async (_name, rows) => {
      const inserted = await eachInserted(library.knex(), rows)
      const bulkInserted = await savedBy(() => library.knex().bulkInsert(sourceOf(copies(rows))))

      expect(inserted).toHaveLength(rows.length)
      expect(bulkInserted).toEqual(inserted)
    })

    it.each(['doc', 'docb', 'own_doc'])('an array for the json column %s, which insert() refuses, stays json', async (column) => {
      const list = [1, { b: 2 }, 'x"y']

      await library.knex().bulkInsert(sourceOf([{ [column]: list }, { [column]: [] }, { [column]: null }]))

      const saved = (await library.db('et_rows').pluck(column).orderBy('id')) as unknown[]
      expect(saved).toEqual([list, [], null])
    })
  })
})
