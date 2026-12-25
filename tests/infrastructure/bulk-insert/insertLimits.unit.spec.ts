import { describe, expect, it } from 'vitest'

import { maxRowsPerInsert } from '../../../src/infrastructure/bulk-insert/shared/insertLimits'

describe('maxRowsPerInsert', () => {
  it.each([
    ['mssql', 1, 1000],
    ['mssql', 2, 1000],
    ['mssql', 3, 699],
    ['mssql', 1024, 2],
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
    expect(maxRowsPerInsert('mssql', 0)).toBe(1000)
  })
})
