import { MikroORM } from '@mikro-orm/postgresql'
import type { CompiledQuery, Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import { loadThrough } from '../../../src/infrastructure/bulk-insert/mikro/allowBulkLoad'
import { allowBulkLoad } from '../../../src/mikro'
import { settledWithin } from '../support/calls'
import { connectionConfig } from '../support/knexLedger'

interface IParameter {
  type: { name: string }
  value: unknown
}

const typesOfKysely = ['NVarChar', 'VarBinary']

async function loadWith(parametersOf: (values: readonly unknown[]) => IParameter[] | undefined): Promise<{ loads: number; sent: number }> {
  const execSql = vi.fn((request: { done: () => void }) => request.done())
  const connection = { execSql }
  await allowBulkLoad(connection)
  const kysely = {
    executeQuery: ({ parameters }: CompiledQuery) =>
      new Promise<void>((done) => connection.execSql({ parameters: parametersOf(parameters), done } as { done: () => void })),
  }
  const load = vi.fn(() => Promise.resolve(1))

  const count = await loadThrough(kysely as unknown as Kysely<any>, load)

  expect(count).toBe(load.mock.calls.length ? 1 : undefined)
  return { loads: load.mock.calls.length, sent: execSql.mock.calls.length }
}

const named = (names: string[]) => (values: readonly unknown[]) => values.map((value, index) => ({ type: { name: names[index] }, value }))

describe('allowBulkLoad() with a request it does not know', () => {
  it('a request as Kysely makes it today starts the load, and is sent after it', async () => {
    expect(await loadWith(named(typesOfKysely))).toEqual({ loads: 1, sent: 1 })
  })

  it.each<[string, Parameters<typeof loadWith>[0]]>([
    ['without parameters', () => undefined],
    ['with another type for a text', named(['VarChar', 'VarBinary'])],
    ['with another type for bytes', named(['NVarChar', 'Image'])],
    ['with one parameter only', (values) => named(typesOfKysely)(values).slice(0, 1)],
  ])('%s: it is sent as it is, and no load starts', async (_what, parametersOf) => {
    expect(await loadWith(parametersOf)).toEqual({ loads: 0, sent: 1 })
  })
})

it('allowBulkLoad() in the configuration of MikroORM on PostgreSQL: queries work, and the ORM closes', async () => {
  const { host, port, user, password, database: dbName } = connectionConfig('postgresql').connection as Record<string, string>
  const login = { host, port: Number(port), user, password, dbName }
  const orm = await MikroORM.init({ ...login, entities: [], discovery: { warnWhenNoEntities: false }, onCreateConnection: allowBulkLoad })

  expect(await settledWithin(2000, orm.em.getConnection().execute('select 1 as one'))).toEqual([{ one: 1 }])
  await settledWithin(2000, orm.close(true))
})
