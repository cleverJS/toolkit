import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { IdentityMapper } from '../../../src'
import { KnexRepository } from '../../../src/knex'
import { isSqlServerConfigured, itemsStream, rejectionOf } from '../support/calls'
import { connectKnexLedger, IKnexLedger } from '../support/knexLedger'

const DROP = 'drop table if exists [ts_price-list], [ts.dotted], [ts_plain]; drop table if exists [ts-schema].[order]'

describe.skipIf(!isSqlServerConfigured())('bulkInsert() of a KnexRepository with BulkLoad on SQL Server', () => {
  let ledger: IKnexLedger

  beforeAll(async () => {
    ledger = connectKnexLedger('mssql')
    await ledger.db.raw("if schema_id('ts-schema') is null exec('create schema [ts-schema]')")
    await ledger.db.raw(DROP)
  })

  afterEach(() => ledger.db.raw(DROP))

  afterAll(async () => {
    await ledger.db.raw('drop schema [ts-schema]')
    await ledger.db.destroy()
  })

  const load = (table: string, row: object): Promise<number> =>
    new KnexRepository<object, object>(ledger.scope, new IdentityMapper<object>(), { table, conditionRegistry: ledger.conditionRegistry }).bulkInsert(
      itemsStream([row])
    )

  const codesOf = async (table: string): Promise<unknown[]> =>
    (await ledger.db.raw<{ code: string }[]>(`select code from ${table}`)).map(({ code }) => code)

  describe.each([
    ['a hyphen', '[ts_price-list]', ['ts_price-list', 'dbo.ts_price-list', '[ts_price-list]', '[dbo].[ts_price-list]']],
    ['a dot', '[ts.dotted]', ['[ts.dotted]', 'dbo.[ts.dotted]']],
    ['a reserved word in a schema with a hyphen', '[ts-schema].[order]', ['ts-schema.order', '[ts-schema].[order]']],
  ])('a table whose name has %s', (_what, created, names) => {
    it.each(names)('is found as %s', async (name) => {
      await ledger.db.raw(`create table ${created} (code nvarchar(20))`)

      expect(await load(name, { code: 'a' })).toBe(1)

      expect(await codesOf(created)).toEqual(['a'])
    })
  })

  describe.each(['xml', 'geography', 'hierarchyid', 'sql_variant', 'rowversion'])('a table with a column of the type %s', (type) => {
    it('takes rows that do not have this column', async () => {
      await ledger.db.raw(`create table ts_plain (code nvarchar(20), other ${type})`)

      expect(await load('ts_plain', { code: 'a' })).toBe(1)

      expect(await codesOf('ts_plain')).toEqual(['a'])
    })

    it('refuses rows that have it, names the type, saves nothing, and the next call works', async () => {
      await ledger.db.raw(`create table ts_plain (code nvarchar(20), other ${type})`)

      const error = await rejectionOf(load('ts_plain', { code: 'a', other: 'x' }))

      expect(error.message).toBe(`Unsupported MSSQL column type for bulk insert: "${type === 'rowversion' ? 'timestamp' : type}"`)
      expect(await load('ts_plain', { code: 'b' })).toBe(1)
      expect(await codesOf('ts_plain')).toEqual(['b'])
    })
  })
})
