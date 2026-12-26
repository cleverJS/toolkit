import type { Knex } from 'knex'
import { createWriteStream } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IRepository, TransactionRolledBackError } from '../../src'

import { caught, drain, firstRowOf, forEachRow, gate, rejectionOf, settledWithin, sleep } from './support/calls'
import { allRefusedWith, asNotes, AT_ONCE_MS, codeOf, codesOf, numberedNotes, otherCalls, toNote } from './support/otherCalls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  IRow,
  IServer,
  IStreamTarget,
  knexNotes,
  openServer,
  openTarget,
  savedNotes,
  sentThrough,
  targets,
  TRows,
  wayNames,
  ways,
} from './support/streamTargets'

const TEST_MS = 30_000

const besideStream = {
  code: 'ERR_STREAM_OPEN',
  message: 'A stream of this transaction is still open, so this call was not sent. Read the stream to its end or stop it first',
}
const besideNested = {
  code: 'ERR_STREAM_OPEN',
  message: 'A nested transaction is still open, so the stream was not started. Wait for its end first',
}

async function readPausingAtFirstRow(rows: TRows, atFirstRow: () => Promise<void>): Promise<number> {
  const reader = rows[Symbol.asyncIterator]()
  await reader.next()
  await atFirstRow()
  const others = await drain({ [Symbol.asyncIterator]: () => reader })
  return 1 + others.length
}

function readThenCallInEndListener(rows: TRows, call: () => Promise<unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    rows.on('data', () => undefined).on('end', () => void call().then(resolve, reject))
  })
}

async function insertThrough(connection: Knex): Promise<void> {
  await connection('ss_notes').insert({ text: 'refused' })
}

function onStatement({ scope }: IStreamTarget, statement: RegExp, act: () => void): void {
  const connection = scope.getConnection() as Knex
  connection.on('query', ({ sql }: { sql: string }) => statement.test(sql) && act())
}

function toLine(): Transform {
  return new Transform({ writableObjectMode: true, transform: (row, _encoding, done) => done(null, `${JSON.stringify(row)}\n`) })
}

describe.each(targets)('other calls of a transaction while one of its streams is open, %s on %s, pool of one', (library, database) => {
  let server: IServer
  let target: IStreamTarget
  let folder: string

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
    folder = await mkdtemp(join(tmpdir(), 'scope-stream-'))
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, database])
  })

  async function endHangingSessions(): Promise<void> {
    if ((await server.openWork(target.program)) > 0) {
      await server.endSessions(target.program)
    }
  }

  afterEach(async () => {
    await target.close()
    await endHangingSessions()
  }, TEST_MS)

  afterAll(async () => {
    await rm(folder, { recursive: true })
    await dropStreamTables(server)
    await server.close()
  })

  function note(text: string): Promise<unknown> {
    return target.notes.insert({ text })
  }

  function nestedNote(text: string): Promise<unknown> {
    return target.scope.transaction(() => note(text))
  }

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return settledWithin(8000, target.scope.transaction(fn))
  }

  async function expectSaved(texts: string[]): Promise<void> {
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual(texts)
  }

  describe.each(wayNames)('%s', (way) => {
    function read(last: number): Promise<TRows> {
      return ways[way](target, { last })
    }

    it.each([3, 20_000])(
      'of %i rows: every other call at the first row is refused at once, the rows all arrive, and the transaction commits its own work',
      async (last) => {
        const seen: { codes?: Record<string, string>; sent: string[] } = { sent: [] }

        const tryAllCalls = async (): Promise<void> => {
          const statements = sentThrough(target)
          seen.codes = await codesOf(target)
          seen.sent.push(...statements)
        }

        const count = await inTransaction(async () => {
          await note('before')
          const taken = await readPausingAtFirstRow(await read(last), tryAllCalls)
          await note('after')
          return taken
        })

        expect(seen.codes).toEqual(allRefusedWith('ERR_STREAM_OPEN'))
        expect(seen.sent.filter((text) => /ss_notes|savepoint|lock/i.test(text))).toEqual([])
        expect(count).toBe(last)
        await expectSaved(['before', 'after'])
      },
      TEST_MS
    )

    it.each(['insert()', 'bulkInsert()', 'scope.lock()', 'a nested transaction', 'scope.stream()'])(
      'a refused %s that the code does not catch: the caller gets that error, and nothing is saved',
      async (name) => {
        const refused = (): Promise<unknown> => otherCalls[name](target)

        const error = await rejectionOf(
          inTransaction(async () => {
            await note('before')
            await forEachRow(await read(20_000), refused)
          })
        )

        expect(error).toMatchObject(besideStream)
        await expectSaved([])
      },
      TEST_MS
    )

    it('asked for first and read beside a write: the write is refused, the rows all arrive, and the rest is saved', async () => {
      const [rows, write] = await inTransaction(async () => {
        await note('before')
        return Promise.allSettled([read(20_000).then(drain), note('beside')])
      })

      expect(rows).toMatchObject({ status: 'fulfilled', value: { length: 20_000 } })
      expect(write).toMatchObject({ status: 'rejected', reason: besideStream })
      await expectSaved(['before'])
    })

    it('asked for after a write that is not awaited yet, 20 000 rows: the write goes first, and both work', async () => {
      const count = await inTransaction(async () => {
        const write = settledWithin(AT_ONCE_MS, note('first'))
        const rows = await read(20_000)
        await write
        return (await drain(rows)).length
      })

      expect(count).toBe(20_000)
      await expectSaved(['first'])
    })

    it(
      'asked for after a write that is not awaited yet: the write goes first, 50 times in a row',
      async () => {
        const texts = numberedNotes('first', 50).map(({ text }) => text)

        await inTransaction(async () => {
          for (const text of texts) {
            const write = settledWithin(AT_ONCE_MS, note(text))
            const rows = await read(3000)
            await write
            rows.destroy()
          }
        })

        await expectSaved(texts)
      },
      TEST_MS
    )

    const mostRowsOfOneStatement = library === 'MikroORM' && database === 'mssql' ? 1000 : 3000

    const largeWrites: [string, number, () => Promise<unknown>][] = [
      ['a large insertMany()', mostRowsOfOneStatement, () => target.notes.insertMany(numberedNotes('part', mostRowsOfOneStatement))],
      ['bulkInsert()', 3000, () => target.notes.bulkInsert(Readable.from(numberedNotes('part', 3000)))],
    ]

    it.each(largeWrites.slice(0, library === 'MikroORM' ? 2 : 1))(
      'asked for after %s that is not awaited yet: both work, or that call is refused at once and nothing is saved',
      async (_name, inserted, write) => {
        const outcome = await inTransaction(async () => {
          const written = settledWithin(AT_ONCE_MS, write())
          void caught(written)
          const rows = await read(20_000)
          await written
          return (await drain(rows)).length
        }).catch(({ code, message }: Error & { code?: string }) => code ?? message)

        const saved = (await savedNotes(server)).length
        expect([
          [20_000, inserted],
          ['ERR_STREAM_OPEN', 0],
        ]).toContainEqual([outcome, saved])
        expect(await answerOf(target, server)).toEqual(ANSWERS)
      },
      TEST_MS
    )

    it('asked for while a nested transaction is open: it is refused, and works when that one has ended, saved or failed', async () => {
      const codes: unknown[] = []
      const nested = async (fails: boolean): Promise<void> => {
        const mayEnd = gate()
        const open = target.scope.transaction(async () => {
          await note(fails ? 'before' : 'nested')
          await mayEnd.opened
        })
        codes.push(await rejectionOf(read(3).then(drain)))
        mayEnd.open()
        await caught(open)
        codes.push((await drain(await read(3))).length)
      }

      await inTransaction(async () => {
        await note('before')
        await nested(false)
        await nested(true)
      })

      expect(codes).toMatchObject([besideNested, 3, besideNested, 3])
      await expectSaved(['before', 'nested'])
    })

    it('a nested transaction that was refused leaves the transaction usable for the next one and for the next stream', async () => {
      const refused: unknown[] = []

      const count = await inTransaction(async () => {
        const rows = await read(3)
        refused.push(await rejectionOf(target.scope.transaction(() => note('refused'))))
        await drain(rows)
        await target.scope.transaction(() => note('nested'))
        return (await drain(await read(3))).length
      })

      expect(refused).toMatchObject([besideStream])
      expect(count).toBe(3)
      await expectSaved(['nested'])
    })

    it('inside a nested transaction the rule is the same, and the outer one goes on', async () => {
      const refused: unknown[] = []

      await inTransaction(async () => {
        await target.scope.transaction(async () => {
          const rows = await read(3)
          refused.push(await rejectionOf(note('refused')))
          await drain(rows)
          await note('nested')
        })
        await note('outer')
      })

      expect(refused).toMatchObject([besideStream])
      await expectSaved(['nested', 'outer'])
    })

    const failure = new Error('reader failed')
    const ends: [string, number, (rows: TRows) => Promise<unknown>][] = [
      ['for await to the end', 30, drain],
      ['break', 3000, firstRowOf],
      [
        'destroy()',
        3000,
        (rows) => {
          rows.destroy()
          return Promise.resolve()
        },
      ],
      ['a whole pipeline() into a file', 30, (rows) => pipeline(rows, toLine(), createWriteStream(join(folder, 'rows')))],
      [
        'a failed pipeline()',
        3000,
        async (rows) => {
          const failing = new Writable({ objectMode: true, write: (_row, _encoding, done) => done(failure) })
          expect(await rejectionOf(pipeline(rows, failing))).toBe(failure)
        },
      ],
    ]

    it.each(ends)(
      'after %s the next call works, 50 times in a row',
      async (_how, last, end) => {
        const texts = numberedNotes('after', 50).map(({ text }) => text)

        await inTransaction(async () => {
          for (const [index, text] of texts.entries()) {
            await end(await read(last))
            await (index % 2 ? note(text) : nestedNote(text))
          }
        })

        await expectSaved(texts)
      },
      TEST_MS
    )

    it("a call made inside the listener of its 'end' event works", async () => {
      await inTransaction(async () => readThenCallInEndListener(await read(30), () => note('after')))

      await expectSaved(['after'])
    })

    it.each([0, 3, 20_000])('of %i rows, made and never read: a call is refused until the stream is destroyed', async (last) => {
      const refused: unknown[] = []

      await inTransaction(async () => {
        const rows = await read(last)
        refused.push(await rejectionOf(note('refused')))
        await sleep(20)
        refused.push(await rejectionOf(note('refused')))
        rows.destroy()
        await note('after')
      })

      expect(refused).toMatchObject([besideStream, besideStream])
      await expectSaved(['after'])
    })

    it.each<[string, (rows: TRows) => Readable]>([
      ['a transform behind pipeline()', asNotes],
      ['compose()', (rows) => rows.compose(toNote()) as Readable],
      ['map()', (rows) => rows.map(({ id }: IRow) => ({ text: `row ${id}` }))],
    ])('stopped early through %s: the next call is refused, and works after destroy() of the stream itself', async (_wrapper, wrap) => {
      const refused: unknown[] = []

      await inTransaction(async () => {
        const rows = await read(3000)
        await firstRowOf(wrap(rows))
        refused.push(await rejectionOf(note('refused')))
        rows.destroy()
        await note('after')
      })

      expect(refused).toMatchObject([besideStream])
      await expectSaved(['after'])
    })

    it('bulkInsert() of its rows in the same transaction is refused, and the stream is destroyed: the next call works', async () => {
      const seen: { error?: Error } = {}

      await inTransaction(async () => {
        await note('before')
        seen.error = await rejectionOf(target.notes.bulkInsert((await read(3000)) as Readable & AsyncIterable<INote>))
        await note('after')
      })

      expect(seen.error).toMatchObject(besideStream)
      await expectSaved(['before', 'after'])
    })

    it('bulkInsert() of its rows behind a transform is refused, and the transform is destroyed: the next call works after destroy() of the stream', async () => {
      const seen: { error?: Error; isInputDestroyed?: boolean } = {}

      await inTransaction(async () => {
        await note('before')
        const rows = await read(3000)
        const input = asNotes(rows)
        seen.error = await rejectionOf(target.notes.bulkInsert(input))
        seen.isInputDestroyed = input.destroyed
        rows.destroy()
        await note('after')
      })

      expect(seen.error).toMatchObject(besideStream)
      expect(seen.isInputDestroyed).toBe(true)
      await expectSaved(['before', 'after'])
    })

    it.runIf(library === 'MikroORM')('bulkInsert() whose input asks for a stream of the same transaction is refused', async () => {
      const lazily = async function* (): AsyncGenerator<{ text: string }> {
        for await (const { id } of await read(3000)) {
          yield { text: `row ${id}` }
        }
      }

      const error = await rejectionOf(
        inTransaction(async () => {
          await note('before')
          await target.notes.bulkInsert(Readable.from(lazily()))
        })
      )

      expect(error).toMatchObject(besideStream)
      await expectSaved([])
    })
  })

  describe.runIf(library === 'Knex' && database === 'mssql').each(wayNames)('a call of knex itself beside %s', (way) => {
    const connection = (): Knex => target.scope.getConnection() as Knex

    it.each<[string, number, () => Promise<unknown>]>([
      ['raw()', 3, () => target.execute("insert into ss_notes (text) values ('refused')")],
      ['raw()', 20_000, () => target.execute("insert into ss_notes (text) values ('refused')")],
      ['an insert', 20_000, () => insertThrough(connection())],
      ['a stream', 20_000, () => drain(connection()('ss_notes').select('*').stream())],
      ['a nested transaction', 20_000, () => connection().transaction(insertThrough)],
    ])('%s, %i rows: it is refused at once, the rows all arrive, and the rest is saved', async (_name, last, call) => {
      const seen: { code?: string } = {}
      const tryCall = async (): Promise<void> => {
        seen.code = await codeOf(call())
      }

      const count = await inTransaction(async () => {
        await note('before')
        const taken = await readPausingAtFirstRow(await ways[way](target, { last }), tryCall)
        await target.execute("insert into ss_notes (text) values ('after')")
        return taken
      })

      expect(seen.code).toBe('ERR_STREAM_OPEN')
      expect(count).toBe(last)
      await expectSaved(['before', 'after'])
    })

    it('a second statement of insertMany() that is refused there, and caught: the transaction is rolled back, because the first was sent', async () => {
      const seen: { code?: string } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          const code = codeOf(target.notes.insertMany(numberedNotes('part', 3000)))
          const rows = await ways[way](target, { last: 20_000 })
          seen.code = await code
          await drain(rows)
        })
      )

      expect(seen.code).toBe('ERR_STREAM_OPEN')
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject({ code: 'ERR_STREAM_OPEN' })
      await expectSaved([])
    })

    it('right after break it waits for the end of the stream, and works', async () => {
      await inTransaction(async () => {
        await firstRowOf(await ways[way](target, { last: 20_000 }))
        await target.execute("insert into ss_notes (text) values ('after')")
      })

      await expectSaved(['after'])
    })
  })

  it.runIf(database === 'postgresql')(
    'a setting for this transaction, a count, a stream into a file and an insert: the use this is built for',
    async () => {
      const file = join(folder, 'report')

      const count = await inTransaction(async () => {
        await target.execute("select set_config('app.who', 'ann', true)")
        const total = await target.repositories.ss_rows.count()
        const rows = await target.scope.stream(target.raw("select id, current_setting('app.who') as who from ss_rows order by id"))
        await pipeline(rows, toLine(), createWriteStream(file))
        await note('report written')
        return total
      })

      const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
      expect(lines).toHaveLength(count)
      expect([lines[0], lines.at(-1)]).toEqual(['{"id":1,"who":"ann"}', `{"id":${count},"who":"ann"}`])
      expect(new Set(lines.map((line) => (JSON.parse(line) as { who: string }).who))).toEqual(new Set(['ann']))
      await expectSaved(['report written'])
    }
  )

  describe.runIf(library === 'Knex' && database === 'postgresql')(
    'a write that gives no row back, as on MySQL, so that the call reads the row again',
    () => {
      const withOwnId: INote = { id: 2, text: 'inserted' }

      beforeAll(async () => {
        await server.firstColumn('create view ss_silent_notes as select * from ss_notes')
        await server.firstColumn(`
        create function ss_write_silently() returns trigger language plpgsql as $$
        begin
          if tg_op = 'INSERT' then insert into ss_notes values (new.id, new.text);
          else update ss_notes set text = new.text where id = old.id; end if;
          return null;
        end $$`)
        await server.firstColumn(
          'create trigger ss_silent instead of insert or update on ss_silent_notes for each row execute function ss_write_silently()'
        )
      })

      afterAll(async () => {
        await server.firstColumn('drop view ss_silent_notes')
        await server.firstColumn('drop function ss_write_silently')
      })

      it.each<[string, RegExp, (notes: IRepository<INote, 'id'>) => Promise<INote>]>([
        ['insert()', /^insert/, (notes) => notes.insert(withOwnId)],
        ['updateById()', /^update/, (notes) => notes.updateById(1, { text: 'updated' })],
      ])(
        '%s: that read is refused beside a stream, and caught: the transaction is rolled back, because the write was sent',
        async (_name, write, call) => {
          await server.firstColumn("insert into ss_notes values (1, 'old')")
          const seen: { code?: string; rows?: TRows } = {}
          const openStream = (): void => {
            seen.rows = target.repositories.ss_rows.stream<IRow>({})
          }

          const error = await rejectionOf(
            inTransaction(async () => {
              onStatement(target, write, openStream)
              seen.code = await codeOf(call(knexNotes(target, 'ss_silent_notes')))
              await caught(drain(seen.rows as TRows))
            })
          )

          expect(seen.code).toBe('ERR_STREAM_OPEN')
          expect(error).toBeInstanceOf(TransactionRolledBackError)
          expect(error.cause).toMatchObject(besideStream)
          await expectSaved(['old'])
        }
      )
    }
  )
})
