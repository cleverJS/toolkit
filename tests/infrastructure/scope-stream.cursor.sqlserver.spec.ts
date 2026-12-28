import { RawBuilder, sql } from 'kysely'
import type { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { drain, isSqlServerConfigured, rejectionOf } from './support/calls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  IRow,
  IServer,
  IStreamTarget,
  kyselyOf,
  openServer,
  openTarget,
} from './support/streamTargets'

const TEST_MS = 30_000
const FAST_FORWARD = '4112'
const KEYSET = '4097'

describe.runIf(isSqlServerConfigured())('the server cursor behind scope.stream(), MikroORM on SQL Server', () => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer('mssql')
    await createStreamTables(server, 'mssql')
    await server.firstColumn("exec('create procedure ss_first_rows @last int as select id from ss_rows where id <= @last')")
  }, TEST_MS)

  beforeEach(async () => {
    target = await openTarget(['MikroORM', 'mssql'])
  })

  afterEach(async () => {
    await target.close()
  })

  afterAll(async () => {
    await server.firstColumn('drop procedure ss_first_rows')
    await dropStreamTables(server)
    await server.close()
  })

  async function expectSameAsQueryItself(query: RawBuilder<unknown>): Promise<void> {
    const { rows } = await query.execute(kyselyOf(target.scope))

    expect(await drain(await target.scope.stream(query))).toEqual(rows)
    expect(rows).toHaveLength(1)
  }

  it.each<[string, unknown]>([
    ['a string', 'Привет'],
    ['an empty string', ''],
    ['4000 characters', 'x'.repeat(4000)],
    ['null', null],
    ['the largest int', 2_147_483_647],
    ['the smallest int', -2_147_483_648],
    ['one more than an int', 2_147_483_648],
    ['one less than an int', -2_147_483_649],
    ['a small bigint', 5n],
    ['a big bigint', 9_007_199_254_740_991n],
    ['a fraction', -0.1],
    ['true', true],
    ['a date', new Date('2026-01-02T03:04:05.677Z')],
    ['bytes', Buffer.from([1, 2, 3])],
  ])('%s has the type and the value it has in the query itself', async (_name, value) => {
    await expectSameAsQueryItself(
      sql`select ${value} as value, sql_variant_property(${value}, 'BaseType') as type, sql_variant_property(${value}, 'MaxLength') as size`
    )
  })

  it.each<[string, unknown]>([
    ['4001 characters', 'x'.repeat(4001)],
    ['8001 bytes', Buffer.alloc(8001, 7)],
  ])('%s are not cut', async (_name, value) => {
    await expectSameAsQueryItself(sql`select ${value} as value, datalength(${value}) as size`)
  })

  it('two statements are refused, and the connection comes back', async () => {
    const error = await rejectionOf(target.scope.stream(sql`select 1 as n; select 2 as n`))

    expect(error).toBeInstanceOf(Error)
    expect(error.message).toMatch(/sp_cursoropen/)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('a procedure of one select gives its rows', async () => {
    expect(await drain(await target.scope.stream(sql`exec ss_first_rows ${2}`))).toEqual([{ id: 1 }, { id: 2 }])
  })

  it.each<[string, number, string, (id: number) => boolean]>([
    ['rows are deleted', 5000, 'id in (4000, 4500)', (id) => id === 4000 || id === 4500],
    ['more rows in a row are deleted than one batch holds', 6000, 'id between 2500 and 5500', (id) => id >= 2500 && id <= 5500],
  ])(
    'the server makes a keyset of the cursor, and %s while it is read: they are left out, and the others all arrive',
    async (_name, last, deleted, isDeleted) => {
      await target.execute('select 1 as one')
      const connection = target.connections[0] as Connection
      const send = connection.execSql.bind(connection) as (request: { sqlTextOrProcedure?: string }) => void
      let changed = 0
      connection.execSql = (request: { sqlTextOrProcedure?: string }) => {
        if (request.sqlTextOrProcedure?.includes(FAST_FORWARD)) {
          request.sqlTextOrProcedure = request.sqlTextOrProcedure.replace(FAST_FORWARD, KEYSET)
          changed += 1
        }
        send(request)
      }

      const rows = await target.scope.stream(target.select({ last }))
      const first = rows[Symbol.asyncIterator]()
      await first.next()
      await vi.waitFor(() => expect(rows.readableLength).toBe(500))
      await server.firstColumn(`delete from ss_rows where ${deleted}`)
      const ids = ((await drain({ [Symbol.asyncIterator]: () => first })) as IRow[]).map(({ id }) => id)

      expect(changed).toBe(1)
      expect(ids).toEqual(Array.from({ length: last - 1 }, (_value, index) => index + 2).filter((id) => !isDeleted(id)))
    },
    TEST_MS
  )
})
