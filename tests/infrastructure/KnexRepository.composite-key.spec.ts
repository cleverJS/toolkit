import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper } from '../../src'
import { KnexRepository } from '../../src/knex'

import { isSqlServerConfigured, where } from './support/calls'
import { connectKnexLedger, IKnexLedger, TDatabase } from './support/knexLedger'

interface IPrice {
  shop: number
  sku: string
  amount: number
}

const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

describe.each(databases)('KnexRepository over a table with a composite primary key, on %s', (database) => {
  let ledger: IKnexLedger
  let prices: KnexRepository<IPrice, IPrice>

  beforeAll(async () => {
    ledger = connectKnexLedger(database)
    await ledger.db.schema.dropTableIfExists('kck_prices')
    await ledger.db.schema.createTable('kck_prices', (table) => {
      table.integer('shop').notNullable()
      table.string('sku', 10).notNullable()
      table.integer('amount').notNullable()
      table.primary(['shop', 'sku'])
    })
    prices = new KnexRepository<IPrice, IPrice>(ledger.scope, new IdentityMapper<IPrice>(), {
      table: 'kck_prices',
      primary: ['shop', 'sku'],
      conditionRegistry: ledger.conditionRegistry,
    })
  })

  beforeEach(async () => {
    await ledger.db('kck_prices').delete()
    await ledger.db('kck_prices').insert([
      { shop: 1, sku: 'a', amount: 1 },
      { shop: 1, sku: 'b', amount: 2 },
      { shop: 2, sku: 'a', amount: 3 },
    ])
  })

  afterAll(async () => {
    await ledger.db.schema.dropTableIfExists('kck_prices')
    await ledger.db.destroy()
  })

  const stored = async (): Promise<string[]> => {
    const rows = await ledger.db<IPrice>('kck_prices').orderBy(['shop', 'sku'])
    return rows.map(({ shop, sku, amount }) => `${shop}${sku}=${amount}`)
  }

  it('updateById() changes that one row and returns it', async () => {
    expect(await prices.updateById({ shop: 1, sku: 'b' }, { amount: 20 })).toEqual({ shop: 1, sku: 'b', amount: 20 })
    expect(await stored()).toEqual(['1a=1', '1b=20', '2a=3'])
  })

  it('updateOne() by another column changes the row it found, not the others with the same first part of the key', async () => {
    await prices.updateOne(where({ amount: 1 }), { amount: 10 })

    expect(await stored()).toEqual(['1a=10', '1b=2', '2a=3'])
  })

  it('deleteById() removes that one row', async () => {
    expect(await prices.deleteById({ shop: 1, sku: 'a' })).toBe(1)
    expect(await stored()).toEqual(['1b=2', '2a=3'])
  })
})
