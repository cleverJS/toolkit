import { describe, expect, it } from 'vitest'

import { assertBatchSize, fitsOneInsert, maxRowsPerInsert } from '../../../src/infrastructure/bulk-insert/shared/insertLimits'
import { KyselyChunkedBulkInsertStrategy } from '../../../src/mikro'

describe('maxRowsPerInsert', () => {
  it.each([
    ['mssql', 1, 500],
    ['mssql', 5, 100],
    ['mssql', 30, 16],
    ['mssql', 1024, 1],
    ['postgres', 70, 936],
    ['postgresql', 70, 936],
    ['cockroachdb', 70, 936],
    ['redshift', 70, 936],
    ['mysql', 70, 936],
    ['sqlite3', 1, 500],
    ['sqlite3', 10, 99],
    ['sqlite', 1, 999],
    ['sqlite', 10, 99],
    ['unknown', 10, 99],
    ['oracledb', 10, 99],
  ])('on %s an insert of %i columns takes at most %i rows', (dialect, columns, rows) => {
    expect(maxRowsPerInsert(dialect, columns)).toBe(rows)
  })

  it('is one row when a single row is already over the limit', () => {
    expect(maxRowsPerInsert('sqlite', 1500)).toBe(1)
  })

  it('is a positive number of rows when there are no columns', () => {
    expect(maxRowsPerInsert('mssql', 0)).toBe(500)
  })
})

describe('assertBatchSize', () => {
  it.each([0, -1, 1.5, NaN])('refuses %s, and the error names who got it', (batchSize) => {
    const message = `batchSize must be a positive integer, got ${batchSize}`

    expect(() => assertBatchSize(batchSize)).toThrow(`insertMany(): ${message}`)
    expect(() => new KyselyChunkedBulkInsertStrategy(batchSize)).toThrow(`KyselyChunkedBulkInsertStrategy: ${message}`)
  })
})

describe('fitsOneInsert', () => {
  it.each([
    ['mssql', 1000, 2098, true],
    ['mssql', 1001, 1001, false],
    ['mssql', 700, 2099, false],
    ['postgres', 5000, 65_535, true],
    ['postgres', 5000, 65_536, false],
    ['mysql', 5000, 65_536, false],
    ['sqlite3', 501, 501, false],
  ])('on %s one insert of %i rows with %i values fits: %s', (dialect, rows, values, fits) => {
    expect(fitsOneInsert(dialect, rows, values)).toBe(fits)
  })
})
