import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { allowBulkLoad } from '../../../src/mikro'
import { isSqlServerConfigured } from '../support/calls'
import { IEveryMssqlType, openEveryMssqlType } from '../support/everyMssqlType'
import { sourceOf } from '../support/everyType'

it.skipIf(!isSqlServerConfigured())('allowBulkLoad() called twice for a connection: each bulkInsert() is still one load', async () => {
  const library = await openEveryMssqlType({ onCreateConnection: (connection) => allowBulkLoad(connection).then(() => allowBulkLoad(connection)) })
  try {
    expect(await library.table().bulkInsert(sourceOf([{ txt: 'a' }, { txt: 'b' }]))).toBe(2)

    expect(library.sent.filter((sql) => sql.startsWith('insert bulk'))).toHaveLength(1)
    expect(await library.db('mt_table').pluck('txt').orderBy('id')).toEqual(['a', 'b'])
  } finally {
    await library.close()
  }
})

describe.skipIf(!isSqlServerConfigured())('bulkInsert() of a MikroRepository on SQL Server without allowBulkLoad in the configuration', () => {
  let library: IEveryMssqlType

  beforeAll(async () => {
    library = await openEveryMssqlType({ onCreateConnection: () => Promise.resolve() })
  })

  afterAll(async () => {
    vi.restoreAllMocks()
    await library.close()
  })

  it('inserts in batches, in and outside a transaction, and warns once in the process', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
    const rows = Array.from({ length: 1500 }, (_, num) => ({ txt: 'a', num }))

    expect(await library.table().bulkInsert(sourceOf(rows))).toBe(1500)
    expect(await library.scope.transaction(() => library.table().bulkInsert(sourceOf([{ txt: 'b', num: 1500 }])))).toBe(1)

    expect(await library.db('mt_table').pluck('num').orderBy('id')).toEqual([...rows.map(({ num }) => num), 1500])
    expect(library.sent.filter((sql) => /\binsert into\b/.test(sql))).toHaveLength(7)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('onCreateConnection: allowBulkLoad')
  })
})
