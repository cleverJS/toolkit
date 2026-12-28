import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { IdentityMapper } from '../../src'
import { KnexRepository } from '../../src/knex'

import { isSqlServerConfigured, numberedItems } from './support/calls'
import { connectKnexLedger, IKnexLedger } from './support/knexLedger'

interface IWideRow {
  id: number
  code: string
  n1?: number
  n2?: number
  n3?: number
  n4?: number
  n5?: number
}

const TABLE = 'kur_wide'

describe.skipIf(!isSqlServerConfigured())('KnexRepository.insertMany() on SQL Server of rows with different fields', () => {
  let ledger: IKnexLedger
  let rows: KnexRepository<IWideRow, IWideRow, 'id'>

  beforeAll(async () => {
    ledger = connectKnexLedger('mssql')
    await ledger.db.schema.dropTableIfExists(TABLE)
    await ledger.db.schema.createTable(TABLE, (table) => {
      table.increments('id').primary()
      table.string('code', 10).notNullable()
      for (const column of ['n1', 'n2', 'n3', 'n4', 'n5']) {
        table.integer(column).nullable()
      }
    })
    rows = new KnexRepository<IWideRow, IWideRow, 'id'>(ledger.scope, new IdentityMapper<IWideRow>(), {
      table: TABLE,
      primary: ['id'],
      conditionRegistry: ledger.conditionRegistry,
    })
  })

  afterAll(async () => {
    await ledger.db.schema.dropTableIfExists(TABLE)
    await ledger.db.destroy()
  })

  it('the columns of all rows count: a first row with one column does not raise the size of the parts', async () => {
    const wide = numberedItems('r', 1000).map((row, n) => ({ ...row, n1: n, n2: n, n3: n, n4: n, n5: n }))

    await rows.insertMany([{ code: 'first' }, ...wide])

    const [saved] = await ledger.db(TABLE).count('* as rows').sum('n5 as sum')
    expect(saved).toEqual({ rows: 1001, sum: 499_500 })
  })
})
