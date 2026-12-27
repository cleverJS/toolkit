import { raw } from '@mikro-orm/core'
import { sql } from 'kysely'
import { randomBytes } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IRepository } from '../../../src'
import { IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, rejectionOf } from '../support/calls'
import { columnTypes, IEveryMssqlType, openEveryMssqlType, TColumn } from '../support/everyMssqlType'
import { sourceOf, TRow } from '../support/everyType'

const at = new Date('2026-07-01T22:30:31.123Z')
const uid = '0b8f7a7e-6f0d-4a53-9b43-0d7b7a5f8f11'
const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join('')
const textColumns: TColumn[] = ['ch5', 'nch5', 'vc20', 'nvc20', 'cyrillic', 'utf8', 'vmax', 'nmax']
const timeColumns: TColumn[] = ['dt', 'small_dt', 'dt0', 'dt3', 'dt7', 'off7', 'day', 'time7']
const numberColumns: TColumn[] = ['amount', 'cash', 'coins', 'dbl', 'sgl', 'flag', 'tiny', 'num', 'big', 'nvc20']

const inEach = (columns: TColumn[], value: unknown): TRow => Object.fromEntries(columns.map((column) => [column, value]))

const inBothWays: [string, TRow][] = [
  ['bytes', { bin: Buffer.from([0, 1, 92, 255]), bin5: Buffer.from([1, 0]), fixed5: Buffer.from([1, 2]) }],
  ['a text with quotes, backslashes and spaces at both ends', inEach(textColumns, ` '"\\ `)],
  ['JSON from an object', { doc: { a: 'x"y\t\\Ж', b: [1, null] } }],
  ['JSON from an array', { doc: [1, { a: 2 }] }],
  ['a Date', inEach(timeColumns, at)],
  ['a Date in the last millisecond of a year', inEach(timeColumns, new Date('2026-12-31T23:59:59.999Z'))],
  ['a Date before 1970', inEach(timeColumns, new Date('1905-01-02T03:04:05.006Z'))],
  ['one', inEach(numberColumns, 1)],
  ['a fraction', inEach(['amount', 'cash', 'coins', 'dbl', 'sgl'], 0.1)],
  ['a tiny number', inEach(['amount', 'cash', 'coins', 'dbl', 'sgl'], 1.25e-7)],
  ['a bigint', { big: 9_223_372_036_854_775_807n }],
  ['true', { flag: true, num: true }],
  ['false', { flag: false, num: false }],
  ['a uuid', { uid }],
  ['null in every column', inEach(Object.keys(columnTypes) as TColumn[], null)],
]

const withBulkLoad: [string, TRow][] = [
  ['no bytes', { bin: Buffer.alloc(0), bin5: Buffer.alloc(0), fixed5: Buffer.alloc(0) }],
  ['1 MB of bytes', { bin: randomBytes(1024 * 1024) }],
  ['a part of a larger Buffer', { bin: Buffer.from([9, 0, 1, 255, 9]).subarray(1, 4) }],
  ['an empty text', inEach(textColumns, '')],
  ['letters of other alphabets', { nch5: 'Жяš', nvc20: 'Привет, šč', nmax: '漢字 \u{1f600}' }],
  ['control characters and NUL', { nmax: `${controls}\u007f\u0085\u2028\u2029\ufeff`, vmax: `a\u0000b\tc` }],
  ['lone surrogates', { nmax: 'a\ud83db\ude00c' }],
  ['100,000 characters', { nmax: 'Ж'.repeat(100_000), vmax: 'x'.repeat(100_000) }],
  ['zero', inEach(numberColumns, 0)],
  ['a negative number', inEach(['amount', 'cash', 'coins', 'dbl', 'sgl', 'num', 'big'], -7)],
  ['more digits than the column has', inEach(['amount', 'cash', 'coins', 'dbl', 'sgl'], 1.123456789012345)],
  ['a number that is smaller than any decimal', inEach(['amount', 'price', 'cash', 'dbl'], 1.5e-200)],
  ['a huge number', { amount: 1.5e21, dbl: 1.5e300, sgl: 1.5e30 }],
  ['a number with 17 digits for a float', { dbl: 32_286_639_177_373_910, sgl: 32_286_639_177_373_910 }],
  ['a decimal as text, longer than a number of JavaScript is exact', { amount: '1234567890123456789012345678.0123456789' }],
  ['the limits of the integers', { tiny: 255, num: -2_147_483_648, big: Number.MAX_SAFE_INTEGER }],
]

const refused: [string, TRow][] = [
  ['bytes that are too long', { bin5: Buffer.alloc(6, 1) }],
  ['a text for bytes', { bin: 'abcd' }],
  ['bytes for a text', { nvc20: Buffer.from('ab') }],
  ['a text that is too long', { vc20: 'x'.repeat(21) }],
  ['a text of 5,000 characters for nvarchar(20)', { nvc20: 'x'.repeat(5000) }],
  ['a time that is none', { dt7: 'yesterday' }],
  ['a text for a number', { num: '12a' }],
  ['a number that is too large', { tiny: 256 }],
  ['a number with a fraction for an integer', { num: 5.5 }],
  ['NaN', { dbl: Number.NaN }],
]

describe.skipIf(!isSqlServerConfigured())('the values that bulkInsert() of a MikroRepository stores on SQL Server', () => {
  let library: IEveryMssqlType

  beforeAll(async () => {
    vi.stubEnv('TZ', 'Europe/Ljubljana')
    library = await openEveryMssqlType()
  })

  beforeEach(async () => {
    await library.db.raw('truncate table mt_types')
    library.sent.length = 0
  })

  afterAll(async () => {
    await library.close()
    vi.unstubAllEnvs()
  })

  const batches = new KyselyChunkedBulkInsertStrategy()
  const ways: [string, IMikroBulkInsertStrategy | undefined][] = [
    ['BulkLoad', undefined],
    ['batches', batches],
  ]

  const saved = async (column: string): Promise<unknown[]> => library.db('mt_types').pluck(column).orderBy('id')

  async function expectSameAsInsert(types: IRepository<TRow, 'id'>, row: TRow): Promise<void> {
    await library.types().insert({ ...row })
    expect(await types.bulkInsert(sourceOf([{ ...row }, { ...row }]))).toBe(2)

    const [{ initial, made, ...inserted }, ...bulk] = await library.savedBytes()
    expect(bulk).toEqual(Array(2).fill({ ...inserted, initial: null, made: null }))
    for (const [column, value] of Object.entries(row)) {
      expect(inserted[column] === null).toBe(value === null)
    }
  }

  describe.each(ways)('with %s', (way, strategy) => {
    it.each(inBothWays)('%s, the same as with insert()', async (_name, row) => {
      await expectSameAsInsert(library.types(strategy), row)
    })

    it('the rows go as the mapper returned them: no custom type, no onCreate and no default of the entity', async () => {
      const row = { trimmed: ' a ', doc: '{"a":1}', dt7: '2026-07-01 22:30:31.1234567' }

      await library.types(strategy).bulkInsert(sourceOf([row]))

      const { db } = library
      const [stored] = await db<TRow>('mt_types').select('trimmed', 'doc', db.raw('convert(varchar(27), dt7, 121) as dt7'), 'initial', 'made', 'dflt')
      expect(stored).toEqual({ ...row, initial: null, made: null, dflt: 'from the column' })
    })

    it('letters outside the collation of the database, a number beside a text, and a backslash before a line break come back whole', async () => {
      await library.types(strategy).bulkInsert(
        sourceOf([
          { price: 1.5, cyrillic: 'Привет', nmax: 'Ж\\\nb' },
          { price: '2.25', cyrillic: 'b', nmax: 'a\\\r\nb' },
        ])
      )

      expect(await saved('price')).toEqual([1.5, 2.25])
      expect(await saved('cyrillic')).toEqual(['Привет', 'b'])
      expect(await saved('nmax')).toEqual(['Ж\\\nb', 'a\\\r\nb'])
    })

    it('raw() of MikroORM as a value is refused, and nothing is saved', async () => {
      const rows = [{ nvc20: 'a' }, { nvc20: raw("upper('secret')") }]

      const error = await rejectionOf(library.types(strategy).bulkInsert(sourceOf(rows)))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(error.message).not.toContain('secret')
      expect(await saved('nvc20')).toEqual([])
    })

    it.runIf(way === 'BulkLoad').each(withBulkLoad)('%s, the same as with insert()', async (_name, row) => {
      await expectSameAsInsert(library.types(strategy), row)
      expect(library.sent.filter((text) => text.startsWith('insert bulk'))).toHaveLength(1)
    })

    it.runIf(way === 'BulkLoad').each(refused)('%s: an error, nothing is saved, and the next insert works', async (_name, row) => {
      await expect(library.types().bulkInsert(sourceOf([{ ...row }]))).rejects.toBeInstanceOf(Error)

      expect(await library.types().bulkInsert(sourceOf([{ nvc20: 'next' }]))).toBe(1)
      expect(await saved('nvc20')).toEqual(['next'])
    })
  })

  it('300 numbers of any size, in float, real and decimal, with BulkLoad as with insert()', async () => {
    let seed = 7
    const random = (): number => {
      seed = (seed * 16_807) % 2_147_483_647
      return seed / 2_147_483_647
    }
    const rows = Array.from({ length: 300 }, () => {
      const number = (random() - 0.5) * 10 ** (Math.floor(random() * 32) - 12)
      return { dbl: number, sgl: number, amount: number }
    })

    for (const row of rows) {
      await library.types().insert({ ...row })
    }
    await library.types().bulkInsert(sourceOf(rows))

    const numbers = await library.db('mt_types').select('dbl', 'sgl', 'amount').orderBy('id')
    expect(numbers).toHaveLength(600)
    expect(numbers.slice(300)).toEqual(numbers.slice(0, 300))
  })

  it('sql of Kysely as a value is refused with BulkLoad, which cannot run it, and is run in batches', async () => {
    const rows = (): TRow[] => [{ nvc20: 'a' }, { nvc20: sql`upper('secret')` }]

    const error = await rejectionOf(library.types().bulkInsert(sourceOf(rows())))

    expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
    expect(error.message).not.toContain('secret')
    expect(await saved('nvc20')).toEqual([])

    await library.types(batches).bulkInsert(sourceOf(rows()))
    expect(await saved('nvc20')).toEqual(['a', 'SECRET'])
  })
})
