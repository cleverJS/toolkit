import { ConditionAdapterRegistry } from '@cleverjs/condition-builder'
import type { BaseEntity } from '@mikro-orm/core'
import knex, { Knex } from 'knex'
import { CamelCasePlugin, Kysely, KyselyPlugin, sql } from 'kysely'
import { PassThrough, Readable, Writable } from 'node:stream'
import type { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, IFindAllWithSelect, IRepository, IRowStreamOptions } from '../../src'
import { IRowStreamOptions as IKnexStreamOptions, KnexConnectionScope, KnexRepository } from '../../src/knex'
import { IRowStreamOptions as IMikroStreamOptions, MikroConnectionScope, MikroRepository } from '../../src/mikro'

import { drain, firstRowOf, firstRowsOf, forEachRow, rejectionOf, settledWithin, sleep } from './support/calls'
import {
  ANSWER_MS,
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  FAILING_ROW,
  IRow,
  IServer,
  IStreamTarget,
  ITargetOptions,
  kyselyOf,
  openServer,
  openTarget,
  savedNotes,
  TAnyKysely,
  targets,
  TRows,
} from './support/streamTargets'

const TEST_MS = 30_000
const REFUSALS = {
  MikroORM: 'MikroConnectionScope.stream() takes a Kysely select or raw `sql` query, not run yet',
  Knex: 'KnexConnectionScope.stream() takes a Knex select or raw() query, not run yet',
}

interface IPerson {
  id: number
  name: string
}

type TIsAny<T> = 0 extends 1 & T ? true : false

export async function typesOfTheRows(
  mikro: MikroConnectionScope,
  knexScope: KnexConnectionScope,
  db: Kysely<{ person: IPerson }>,
  people: IRepository<IPerson>
): Promise<unknown[]> {
  const seen: unknown[] = []
  for await (const row of await mikro.stream(db.selectFrom('person').select(['id', 'name as label']), { idleMs: 1000 })) {
    const isAny: TIsAny<typeof row> = false
    const label: string = row.label
    // @ts-expect-error the select has no such column
    seen.push(isAny, label, row.name)
  }
  for await (const row of await mikro.stream(sql<{ total: number }>`select 1 as total`)) {
    const isAny: TIsAny<typeof row> = false
    const total: number = row.total
    seen.push(isAny, total)
  }
  for await (const row of await knexScope.stream(knexScope.getConnection()<IPerson>('person').select('id', 'name'))) {
    const isAny: TIsAny<typeof row> = false
    const name: string = row.name
    seen.push(isAny, name)
  }
  for await (const row of await knexScope.stream<IPerson>(knexScope.getConnection().raw('select * from person'))) {
    const isAny: TIsAny<typeof row> = false
    seen.push(isAny)
  }
  const readable: Readable = await mikro.stream(db.selectFrom('person').selectAll())
  seen.push(readable)
  seen.push(await people.bulkInsert(await mikro.stream(db.selectFrom('person').selectAll())))
  seen.push(await people.bulkInsert(people.stream<IPerson>({})))
  // @ts-expect-error the stream is only read
  const writable: Writable = people.stream<IPerson>({})
  seen.push(writable)
  // @ts-expect-error an insert
  await mikro.stream(db.insertInto('person').values({ id: 1, name: 'x' }).returningAll())
  // @ts-expect-error a query of Knex
  await mikro.stream(knexScope.getConnection()('person').select('*'))
  // @ts-expect-error a query of Kysely
  await knexScope.stream(db.selectFrom('person').selectAll())
  // @ts-expect-error there is no other option
  await mikro.stream(db.selectFrom('person').selectAll(), { batchSize: 10 })
  seen.push(people.stream<IPerson>({}, { idleMs: 1000 }))
  // @ts-expect-error there is no other option here either
  seen.push(people.stream<IPerson>({}, { batchSize: 10 }))
  return seen
}

export const optionsOfEachEntry: [IRowStreamOptions, IKnexStreamOptions, IMikroStreamOptions] = [{ idleMs: 1 }, { idleMs: 1 }, { idleMs: 1 }]

type TRowsOf40<T> = PassThrough & AsyncIterable<T>
type TStreaming = Pick<IRepository<IPerson>, 'bulkInsert' | 'stream'>

export const mockOf40: TStreaming = {
  bulkInsert: (_stream: TRowsOf40<IPerson>) => Promise.resolve(0),
  stream: <R>(_payload: IFindAllWithSelect) => new PassThrough() as TRowsOf40<R>,
}

export abstract class RepositoryOf40 implements TStreaming {
  public abstract bulkInsert(stream: TRowsOf40<IPerson>): Promise<number>
  public abstract stream<R>(payload: IFindAllWithSelect): TRowsOf40<R>
}

export class KnexSubclassOf40 extends KnexRepository<IPerson, IPerson> {
  public override bulkInsert(stream: Readable & AsyncIterable<IPerson>): Promise<number> {
    return super.bulkInsert(stream)
  }

  public override stream<R>(payload: IFindAllWithSelect): Readable & AsyncIterable<R> {
    return super.stream<R>(payload)
  }
}

export class MikroSubclassOf40 extends MikroRepository<BaseEntity, IPerson> {
  public override stream<R>(payload: IFindAllWithSelect): Readable & AsyncIterable<R> {
    return super.stream<R>(payload)
  }
}

function pageOf(db: TAnyKysely, database: string): unknown {
  const rows = db.selectFrom('ss_rows').select('id').where('id', 'in', [5, 6, 7]).where('filler', 'like', 'x%').orderBy('id')
  return database === 'mssql' ? rows.offset(1).fetch(2) : rows.limit(2).offset(1)
}

function writesOfKysely(db: TAnyKysely): unknown[] {
  return [
    db.insertInto('ss_notes').values({ text: 'x' }).returningAll(),
    db.updateTable('ss_notes').set({ text: 'x' }).returningAll(),
    db.deleteFrom('ss_notes').returningAll(),
    db.selectFrom('ss_rows').selectAll().compile(),
  ]
}

function writesOfKnex(db: Knex): unknown[] {
  return [
    db('ss_notes').insert({ text: 'x' }).returning('*'),
    db('ss_notes').update({ text: 'x' }).returning('*'),
    db('ss_notes').delete().returning('*'),
    db('ss_rows').first(),
    db('ss_rows').pluck('id'),
  ]
}

describe.each(targets)('the query of scope.stream(), %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  afterEach(async () => {
    vi.restoreAllMocks()
    await target?.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function open(options?: ITargetOptions): Promise<void> {
    target = await openTarget([library, database], options)
  }

  function db(): Knex {
    return target.scope.getConnection() as Knex
  }

  const moment = database === 'mssql' ? 'datetime2' : 'timestamp'
  const everywhere: [string, string][] = [
    ['a CTE', 'with few as (select id from ss_rows where id <= 3) select * from few order by id'],
    ['a join', 'select a.id, b.filler from ss_rows a join ss_rows b on b.id = a.id + 1 where a.id <= 3 order by a.id'],
    ['a window function', 'select id, sum(id) over (order by id) as running from ss_rows where id <= 3 order by id'],
    ['a union', 'select 1 as n union all select 2 as n'],
    ['a semicolon at the end', 'select 1 as n;'],
    ['a comment at the end', 'select 1 as n -- one'],
    ['null and a date', `select null as nothing, cast('2026-01-02 03:04:05' as ${moment}) as moment`],
    ['a decimal and a big number', 'select cast(1.50 as decimal(10, 2)) as price, cast(9007199254740993 as bigint) as big'],
  ]
  const own: [string, string][] =
    database === 'postgresql'
      ? [
          ['arrays and json', "select array[1, 2] as list, '{\"a\": [1, null]}'::jsonb as doc, '{x,y}'::text[] as words"],
          ['a function that gives rows', 'select * from generate_series(1, 3) as n'],
        ]
      : [
          ['xml and a binary', "select cast('<a/>' as xml) as doc, 0x0102 as bytes"],
          ['a long text', "select cast(replicate(cast('x' as varchar(max)), 9000) as varchar(max)) as long"],
          ['an unnamed column', 'select 1, 2 as two'],
        ]

  it.each([...everywhere, ...own])('%s: the same rows as the query itself', async (_name, text) => {
    await open()

    const expected = await target.execute(text)
    const streamed = await drain(await target.scope.stream(target.raw(text)))

    expect(streamed).toEqual(expected)
    expect(expected.length).toBeGreaterThan(0)
  })

  it('a select builder with bound values and a page', async () => {
    await open()
    const query =
      library === 'Knex'
        ? db()('ss_rows').select('id').whereIn('id', [5, 6, 7]).andWhere('filler', 'like', 'x%').orderBy('id').limit(2).offset(1)
        : pageOf(kyselyOf(target.scope), database)

    expect(await drain(await target.scope.stream(query))).toEqual([{ id: 6 }, { id: 7 }])
  })

  it('a raw query with bound values', async () => {
    await open()
    const query =
      library === 'Knex'
        ? db().raw('select id, ? as label from ss_rows where id = ?', ['a?b', 7])
        : sql`select id, ${'a?b'} as label from ss_rows where id = ${7}`

    expect(await drain(await target.scope.stream(query))).toEqual([{ id: 7, label: 'a?b' }])
  })

  it.runIf(library === 'Knex')('knex.raw() with named values', async () => {
    await open()

    const rows = await drain(await target.scope.stream(db().raw('select id from ss_rows where id = :id', { id: 9 })))

    expect(rows).toEqual([{ id: 9 }])
  })

  it.runIf(library === 'Knex' && database === 'postgresql')('knex.raw() with a question mark that is an operator', async () => {
    await open()

    const rows = await drain(await target.scope.stream(db().raw('select \'{"a": 1}\'::jsonb \\? ? as has', ['a'])))

    expect(rows).toEqual([{ has: true }])
  })

  it.runIf(library === 'Knex' && database === 'mssql')('two columns with one name give what knex gives', async () => {
    await open()
    const text = 'select a.id, b.id from ss_rows a join ss_rows b on b.id = a.id + 1 where a.id <= 2 order by a.id'

    expect(await drain(await target.scope.stream(target.raw(text)))).toEqual(await target.execute(text))
  })

  it('refuses everything that is not a select or a raw query of its library, and sends nothing', async () => {
    await open()
    const notConnected = knex({ client: 'pg' })
    const foreign = library === 'Knex' ? sql`select 1 as one` : notConnected('ss_rows').select('*')
    const writes = library === 'Knex' ? writesOfKnex(notConnected) : writesOfKysely(kyselyOf(target.scope))

    for (const query of [...writes, foreign, Readable.from([{ id: 1 }]), 'select 1 as one', {}, null, undefined]) {
      expect((await rejectionOf(target.scope.stream(query))).message).toBe(REFUSALS[library])
    }

    expect(target.connections).toHaveLength(0)
  })
})

describe.each(targets.filter(([library]) => library === 'MikroORM'))('Kysely plugins and scope.stream(), %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
    target = await openTarget([library, database])
  }, TEST_MS)

  afterAll(async () => {
    await target.close()
    await dropStreamTables(server)
    await server.close()
  })

  it('the plugins of the Kysely behind the scope change the rows, also when they leave some out and know the query by its id', async () => {
    const known = new WeakSet<object>()
    const leavesOut: KyselyPlugin = {
      transformQuery: ({ node, queryId }) => {
        known.add(queryId)
        return node
      },
      transformResult: ({ result, queryId }) => {
        const rows = known.has(queryId) ? result.rows.filter(({ firstName }) => (firstName as number) % 2 === 1) : result.rows
        return Promise.resolve({ ...result, rows })
      },
    }
    const camelCase = kyselyOf(target.scope).withPlugin(new CamelCasePlugin()).withPlugin(leavesOut)
    const scope = new MikroConnectionScope({ getKysely: () => camelCase, getTransactionContext: () => undefined } as never)

    const rows = await drain(await scope.stream(sql`select id as first_name from ss_rows where id <= 5000 order by id`))

    expect(rows).toHaveLength(2500)
    expect(rows.slice(0, 2)).toEqual([{ firstName: 1 }, { firstName: 3 }])
  })

  it('em.getKysely({ columnNamingStrategy, convertValues }) puts its plugin on the query: that changes the statement, but not the rows', async () => {
    const byProperty = kyselyOf(target.scope, { columnNamingStrategy: 'property', convertValues: true })
    const query = byProperty
      .selectFrom('ss_failing')
      .select(['id', 'quotient'])
      .where('id', '=', FAILING_ROW + 1)

    expect(await query.execute()).toEqual([{ id: FAILING_ROW + 1, quotient: 1 }])
    expect(await drain(await target.scope.stream(query))).toEqual([{ id: FAILING_ROW + 1, x: 1 }])
  })
})

describe.each(targets.filter(([library]) => library === 'Knex'))('Knex and scope.stream(), %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  afterEach(async () => {
    vi.restoreAllMocks()
    await target?.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  it('postProcessResponse gets the rows and the context of the query, as with await', async () => {
    const contexts = new Set<unknown>()
    const postProcessResponse = (result: IRow[], context: unknown): unknown => {
      contexts.add(context)
      return result.map(({ id }) => (id === 2 ? null : { ID: id }))
    }
    target = await openTarget([library, database], { knex: { postProcessResponse } })
    const query = (target.scope.getConnection() as Knex)('ss_rows').select('id').where('id', '<=', 3).orderBy('id').queryContext('of the query')

    const rows = await drain(await target.scope.stream(query))

    expect(rows).toEqual([{ ID: 1 }, { ID: 3 }])
    expect([...contexts]).toEqual(['of the query'])
  })

  it('postProcessResponse throws in the middle of a long result: the reader gets its error, and the connection comes back', async () => {
    const failure = new Error('hook failed')
    const postProcessResponse = (result: unknown): unknown => {
      if (Array.isArray(result) && result.some(({ id }: IRow) => id > 1500)) {
        throw failure
      }
      return result
    }
    target = await openTarget([library, database], { knex: { postProcessResponse } })

    const error = await rejectionOf(settledWithin(ANSWER_MS, (async () => drain(await target.scope.stream(target.select())))()))

    expect(error).toBe(failure)
    expect(await answerOf(target, server)).toEqual({ next: 'answers', open: 0 })
  })

  it.runIf(database === 'mssql')('someone else cancels the request: the reader gets an error, not a normal end', async () => {
    target = await openTarget([library, database])
    const rows = await target.scope.stream(target.select())
    const read = rejectionOf(drain(rows))
    ;(target.connections[0] as Connection).cancel()

    expect(await settledWithin(ANSWER_MS, read)).toMatchObject({ code: 'ECANCEL' })
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('tells the listeners of knex about the query', async () => {
    target = await openTarget([library, database])
    const db = target.scope.getConnection() as Knex
    const statements: string[] = []
    db.on('query', ({ sql: text }: { sql: string }) => statements.push(text))

    await drain(await target.scope.stream(target.raw('select 1 as one')))

    expect(statements.filter((text) => text.includes('select 1 as one'))).toHaveLength(1)
  })

  const reads: [string, (target: IStreamTarget, read: { from: 'ss_rows' | 'ss_failing'; last?: number }) => Promise<TRows>][] = [
    ['scope.stream()', ({ scope, select }, read) => scope.stream(select(read))],
    ['repository.stream()', ({ repositories }, { from }) => Promise.resolve(repositories[from].stream<IRow>({}))],
  ]

  it.each(reads)('%s gives the connection back exactly once, after a whole read, an error and an early stop', async (_name, read) => {
    target = await openTarget([library, database])
    const client = (target.scope.getConnection() as Knex).client as Knex.Client
    const acquired = vi.spyOn(client, 'acquireConnection')
    const released = vi.spyOn(client, 'releaseConnection')

    await drain(await read(target, { from: 'ss_rows', last: 200 }))
    await rejectionOf((async () => drain(await read(target, { from: 'ss_failing' })))())
    await firstRowOf(await read(target, { from: 'ss_rows' }))
    await answerOf(target, server)

    expect(acquired).toHaveBeenCalledTimes(4)
    expect(released).toHaveBeenCalledTimes(4)
  })

  it.each([
    ['takes every row', 200],
    ['stops early', 5],
  ])(
    'the reader %s of a result that fits in the buffer, slowly: another query takes the connection meanwhile and runs to its end',
    async (_how, count) => {
      target = await openTarget([library, database])
      const running = database === 'mssql' ? "waitfor delay '00:00:00.5'; select 1 as one" : 'select 1 as one from pg_sleep(0.5)'

      const rows = await target.scope.stream(target.select({ last: 200 }))
      const other = target.execute(running)
      await sleep(200)
      const taken = await firstRowsOf(rows, count)

      expect(taken).toHaveLength(count)
      expect(await settledWithin(ANSWER_MS, other)).toEqual([{ one: 1 }])
      expect(target.connections).toHaveLength(1)
    }
  )

  it.runIf(database === 'mssql').each(['_assignBindings', 'processResponse'])(
    'a knex whose SQL Server client has no %s() is refused loudly, and nothing is sent',
    async (method) => {
      target = await openTarget([library, database])
      const client = (target.scope.getConnection() as Knex).client as object
      Object.assign(client, { [method]: undefined })

      const error = await rejectionOf(target.scope.stream(target.select({ last: 1 })))

      expect(error.message).toMatch(/does not support this version of knex/)
      expect(target.connections).toHaveLength(0)
    }
  )
})

describe('a database that is not PostgreSQL and not SQL Server', () => {
  let db: Knex
  let scope: KnexConnectionScope

  beforeAll(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    scope = new KnexConnectionScope(db)
    await db.schema.createTable('few', (table) => table.integer('id'))
    await db('few').insert([{ id: 1 }, { id: 2 }])
  })

  afterAll(async () => {
    await db.destroy()
  })

  it('scope.stream() refuses it', async () => {
    const error = await rejectionOf(scope.stream(db('few').select('*')))

    expect(error.message).toBe('scope.stream() supports only PostgreSQL and SQL Server, this connection is "sqlite3"')
  })

  it('repository.stream() reads it through the library', async () => {
    const few = new KnexRepository<{ id: number }, { id: number }>(scope, new IdentityMapper(), {
      table: 'few',
      conditionRegistry: new ConditionAdapterRegistry(),
    })

    expect(await drain(few.stream({}))).toEqual([{ id: 1 }, { id: 2 }])
    expect(await firstRowOf(few.stream({}))).toEqual({ id: 1 })
    expect(await scope.transaction(async () => [await firstRowOf(few.stream({})), await few.count()])).toEqual([{ id: 1 }, 2])
  })
})

describe.each(targets.filter(([, database]) => database === 'postgresql'))('PostgreSQL and scope.stream(), %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
    await server.firstColumn(
      `create or replace function ss_note(n int) returns int language plpgsql volatile as $$
       begin insert into ss_notes (text) values ('row ' || n); return 1 / (n - ${FAILING_ROW}); end $$`
    )
  }, TEST_MS)

  afterEach(async () => {
    await target?.close()
    await server.firstColumn('delete from ss_notes')
  })

  afterAll(async () => {
    await server.firstColumn('drop function ss_note')
    await dropStreamTables(server)
    await server.close()
  })

  function noting(first: number, last: number): unknown {
    return target.raw(`select ss_note(n) as x from generate_series(${first}, ${last}) n`)
  }

  it('what a function of the select writes is kept after a whole read', async () => {
    target = await openTarget([library, database])

    await drain(await target.scope.stream(noting(1, 2)))

    expect(await savedNotes(server)).toEqual(['row 1', 'row 2'])
  })

  it('what a function of the select writes is kept after an early stop', async () => {
    target = await openTarget([library, database])

    await firstRowOf(await target.scope.stream(noting(1, 2000)))

    expect(await answerOf(target, server)).toEqual(ANSWERS)
    const saved = await savedNotes(server)
    expect(saved[0]).toBe('row 1')
    expect(saved.length).toBeLessThan(2000)
  })

  it('what a function of the select writes is undone after an error', async () => {
    target = await openTarget([library, database])

    await rejectionOf(drain(await target.scope.stream(noting(FAILING_ROW - 5, FAILING_ROW))))

    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual([])
  })

  it(
    'statement_timeout counts the database, not the reader',
    async () => {
      target = await openTarget([library, database], { driver: { statement_timeout: 300 } })
      let read = 0

      await forEachRow(await target.scope.stream(target.select({ last: 3000 })), async () => {
        read += 1
        if (read % 1000 === 0) {
          await sleep(400)
        }
      })

      expect(read).toBe(3000)
    },
    TEST_MS
  )

  it('the first row does not wait for later ones that take long', async () => {
    target = await openTarget([library, database])
    const started = performance.now()

    const rows = await target.scope.stream(target.raw('select n, pg_sleep(0.05) from generate_series(1, 100) n'))

    expect(performance.now() - started).toBeLessThan(1000)
    rows.destroy()
  })

  it('the query is planned for all its rows, as without a cursor', async () => {
    target = await openTarget([library, database])
    const fraction = async (): Promise<unknown[]> =>
      drain(await target.scope.stream(target.raw("select current_setting('cursor_tuple_fraction') as fraction")))

    expect(await fraction()).toEqual([{ fraction: '1' }])
    expect(await target.scope.transaction(fraction)).toEqual([{ fraction: '1' }])
  })

  it('rows that take 150 ms each arrive once and in order, and the read ends', async () => {
    target = await openTarget([library, database])

    const rows = await target.scope.stream(target.raw('select n as id, pg_sleep(0.15)::text as slept from generate_series(1, 5) n'))

    expect((await drain(rows)).map((row) => (row as IRow).id)).toEqual([1, 2, 3, 4, 5])
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it.each<[string, (rows: () => Promise<TRows>) => Promise<unknown>]>([
    ['read to its end', async (rows) => drain(await rows())],
    ['stopped early', async (rows) => firstRowOf(await rows())],
    ['in a transaction', (rows) => target.scope.transaction(async () => drain(await rows()))],
  ])('a stream %s leaves the settings of the session as they were', async (_how, read) => {
    target = await openTarget([library, database])
    const settings = (): Promise<unknown[]> => target.execute("select name, setting from pg_settings where source = 'session' order by name")
    const before = await settings()

    await read(() => target.scope.stream(target.raw('select n as id from generate_series(1, 5000) n')))

    expect(await settings()).toEqual(before)
    expect(target.connections).toHaveLength(1)
  })
})
