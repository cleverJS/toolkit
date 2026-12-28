import { CompiledQuery, Kysely, PostgresDialect, PostgresPool } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'

class Submittable {
  public submit(): void {}
}

describe('contract with Kysely: `sql` of a compiled query reaches client.query() as it is, which COPY of MikroRepository needs', () => {
  const sent: unknown[] = []
  const pool: PostgresPool = {
    options: {},
    connect: () =>
      Promise.resolve({
        query: (query: unknown) => {
          sent.push(query)
          return Promise.resolve({ command: 'SELECT', rowCount: 0, rows: [] })
        },
        release: () => undefined,
      } as never),
    end: () => Promise.resolve(),
  }
  const kysely = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })

  afterEach(() => {
    sent.length = 0
  })

  function queryWith(sql: object): CompiledQuery {
    return { ...CompiledQuery.raw(''), sql: sql as unknown as string }
  }

  it('on a connection held with kysely.connection()', async () => {
    const copy = new Submittable()

    await kysely.connection().execute((held) => held.executeQuery(queryWith(copy)))

    expect(sent).toHaveLength(1)
    expect(sent[0]).toBe(copy)
  })

  it('in a transaction that MikroORM opens with startTransaction(), and in a savepoint of it', async () => {
    const copy = new Submittable()

    const transaction = await kysely.startTransaction().execute()
    await transaction.executeQuery(queryWith(copy))
    const nested = await transaction.savepoint('one').execute()
    await nested.executeQuery(queryWith(copy))
    await nested.rollback().execute()

    expect(sent.filter((query) => query === copy)).toHaveLength(2)
  })
})
