import type { Knex } from 'knex'
import { pipeline, Readable, Transform } from 'node:stream'
import type { PoolClient } from 'pg'
import type { Connection, Request } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { caught, drain, gate, rejectionOf, settledWithin } from '../support/calls'
import { allRefusedWith, AT_ONCE_MS, codeOf, codesOf, numberedNotes } from '../support/otherCalls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  INotes,
  IRow,
  IServer,
  IStreamTarget,
  notesInBatches,
  openServer,
  openTarget,
  savedNotes,
  sentThrough,
  targets,
} from '../support/streamTargets'

const TEST_MS = 30_000

const besideBulkInsert = {
  code: 'ERR_BULK_INSERT_OPEN',
  message:
    'A bulkInsert() of this transaction is still running, so this call was not sent. ' +
    'Read what its source needs before the insert, or await the insert first',
}

type TText = Pick<INote, 'text'>
type TNotes = Readable & AsyncIterable<INote>

async function* rowsWithLookup(prefix: string, count: number, lookup: () => Promise<unknown>): AsyncGenerator<TText> {
  for (const row of numberedNotes(prefix, count)) {
    await lookup()
    yield row
  }
}

async function* pausingBefore(paused: number, rows: TText[], pause: () => Promise<void>): AsyncGenerator<TText> {
  for (const [index, row] of rows.entries()) {
    if (index === paused) {
      await pause()
    }
    yield row
  }
}

const callbackEnds: [string, () => void][] = [
  ['returned', () => undefined],
  [
    'failed',
    () => {
      throw new Error('the callback failed')
    },
  ],
]

function holdConnectionUntil({ scope }: IStreamTarget, released: Promise<void>, onTaken: () => void): void {
  const client = (scope.getConnection() as Knex).client as Pick<Knex.Client, 'acquireConnection'>
  const acquire = client.acquireConnection.bind(client) as () => Promise<unknown>
  client.acquireConnection = async () => {
    const connection = await acquire()
    onTaken()
    await released
    return connection
  }
}

function holdCatalogReadUntil({ connections }: IStreamTarget, released: Promise<void>, onTaken: () => void): void {
  const client = connections[0] as PoolClient
  const send = client.query.bind(client) as (...args: unknown[]) => unknown
  client.query = ((query: unknown, ...others: unknown[]) => {
    if (typeof query !== 'string' || !query.includes('pg_attribute')) {
      return send(query, ...others)
    }
    onTaken()
    return released.then(() => send(query, ...others))
  }) as typeof client.query
}

function holdColumnsReadUntil({ connections }: IStreamTarget, released: Promise<void>, onTaken: () => void): void {
  const connection = connections[0] as Connection
  const send = connection.execSql.bind(connection) as (request: Request) => void
  connection.execSql = (request: Request) => {
    if (!String(request.sqlTextOrProcedure).includes('sys.columns')) {
      send(request)
      return
    }
    onTaken()
    void released.then(() => send(request))
  }
}

function textsOf(rows: TText[]): string[] {
  return rows.map(({ text }) => text)
}

function sourceOf(rows: Iterable<TText> | AsyncIterable<TText>): TNotes {
  return Readable.from(rows)
}

function sourcePausingBefore(paused: number, rows: TText[]): { source: TNotes; reached: Promise<void>; goOn: () => void } {
  const reached = gate()
  const mayGoOn = gate()
  const pause = (): Promise<void> => {
    reached.open()
    return mayGoOn.opened
  }
  return { source: sourceOf(pausingBefore(paused, rows, pause)), reached: reached.opened, goOn: mayGoOn.open }
}

describe.each(targets)('other calls of a transaction from the call of bulkInsert() to its end, %s on %s, pool of one', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, database])
  })

  afterEach(async () => {
    await target.close()
    if ((await server.openWork(target.program)) > 0) {
      await server.endSessions(target.program)
    }
  }, TEST_MS)

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  function note(text: string): Promise<unknown> {
    return target.notes.insert({ text })
  }

  function findOne(): Promise<unknown> {
    return target.notes.findById(1)
  }

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return settledWithin(8000, target.scope.transaction(fn))
  }

  async function expectSaved(texts: string[]): Promise<void> {
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(new Set(await savedNotes(server))).toEqual(new Set(texts))
  }

  const lookups: [string, () => Promise<unknown>][] = [
    ['findById()', findOne],
    ['scope.lock()', () => target.scope.lock('lookup', { waitMs: 0 })],
    ['a nested transaction', () => target.scope.transaction(findOne)],
    ['scope.stream()', async () => drain(await target.scope.stream(target.select({ last: 1 })))],
    ['repository.stream()', () => drain(target.notes.stream({}))],
  ]

  const strategies: [string, () => INotes][] = [
    ['the strategy of the database', () => target.notes],
    ['batches', () => notesInBatches(target)],
  ]

  describe.each(strategies)('%s', (strategy, repository) => {
    it.each(lookups)(
      'a source that calls %s for each row: bulkInsert() rejects at once with the error, and nothing is saved, on the first and on later calls',
      async (_name, lookup) => {
        const notes = repository()
        const saved: string[] = []

        for (const round of ['first', 'second', 'third']) {
          const refused = target.scope.transaction(async () => {
            await note('before')
            await notes.bulkInsert(sourceOf(rowsWithLookup('refused', 3000, lookup)))
          })
          expect(await rejectionOf(settledWithin(AT_ONCE_MS, refused))).toMatchObject(besideBulkInsert)

          const rows = numberedNotes(round, 100)
          expect(await inTransaction(() => notes.bulkInsert(sourceOf(rows)))).toBe(100)
          saved.push(...textsOf(rows))
        }

        await expectSaved(saved)
      },
      TEST_MS
    )

    it('a source that asks for something only before its first row is refused too', async () => {
      async function* rows(): AsyncGenerator<TText> {
        const found = await target.notes.findAll({})
        yield* numberedNotes(`beside ${found.length}`, 3000)
      }

      const error = await rejectionOf(
        inTransaction(async () => {
          await note('before')
          await repository().bulkInsert(sourceOf(rows()))
        })
      )

      expect(error).toMatchObject(besideBulkInsert)
      await expectSaved([])
    })

    it('a source that catches the error and goes on: every row is saved, and the transaction commits', async () => {
      const codes: string[] = []
      const lookup = async (): Promise<void> => {
        codes.push(await codeOf(findOne()))
      }

      const count = await inTransaction(() => repository().bulkInsert(sourceOf(rowsWithLookup('row', 300, lookup))))

      expect(count).toBe(300)
      expect(codes).toEqual(Array.from({ length: 300 }, () => 'ERR_BULK_INSERT_OPEN'))
      await expectSaved(textsOf(numberedNotes('row', 300)))
    })

    it.each([0, 1590])(
      'while row %i of 2000 is awaited, every other call is refused at once and sends nothing, all rows are saved, and the transaction commits',
      async (paused) => {
        const rows = numberedNotes('row', 2000)
        const seen: { codes?: Record<string, string>; sent?: string[]; inserted?: number } = {}

        await inTransaction(async () => {
          await note('before')
          const { source, reached, goOn } = sourcePausingBefore(paused, rows)
          const inserted = repository().bulkInsert(source)
          await reached
          const sent = sentThrough(target)
          seen.codes = await codesOf(target)
          seen.sent = [...sent]
          goOn()
          seen.inserted = await inserted
          await note('after')
        })

        expect(seen).toEqual({ codes: allRefusedWith('ERR_BULK_INSERT_OPEN'), sent: [], inserted: 2000 })
        await expectSaved(['before', ...textsOf(rows), 'after'])
      },
      TEST_MS
    )

    it('a call made in the same moment, right after it, is refused, and the caller that catches this keeps the rows', async () => {
      const codes: string[] = []

      await inTransaction(async () => {
        const inserted = repository().bulkInsert(sourceOf(numberedNotes('row', 300)))
        codes.push(...(await Promise.all([codeOf(note('refused')), codeOf(repository().bulkInsert(sourceOf(numberedNotes('refused', 3))))])))
        await inserted
      })

      expect(codes).toEqual(['ERR_BULK_INSERT_OPEN', 'ERR_BULK_INSERT_OPEN'])
      await expectSaved(textsOf(numberedNotes('row', 300)))
    })

    it('a call made before it and not awaited: both are saved, or bulkInsert() fails and nothing is saved, 20 times in a row', async () => {
      const notes = repository()
      const mayFail = strategy === 'the strategy of the database' && library === 'Knex' && database === 'mssql'
      const allowed = mayFail ? /^both saved$|not in LoggedIn state/ : /^both saved$/
      const saved: string[] = []
      const outcomes = new Set<string>()

      for (let round = 0; round < 20; round++) {
        const rows = numberedNotes(`row ${round}`, 100)
        const both = inTransaction(() => Promise.all([note(`first ${round}`), notes.bulkInsert(sourceOf(rows))]))
        const outcome = await both.then(
          () => 'both saved',
          ({ message }: Error) => message
        )
        outcomes.add(outcome)
        saved.push(...(outcome === 'both saved' ? [`first ${round}`, ...textsOf(rows)] : []))
      }

      expect([...outcomes].filter((outcome) => !allowed.test(outcome))).toEqual([])
      await expectSaved(saved)
    })

    it(
      'the next call after it works, after one that failed in a nested transaction too, 50 times in a row',
      async () => {
        const notes = repository()
        const codes: string[] = []
        const saved: string[] = []
        const insertRows = async (prefix: string, count: number): Promise<void> => {
          const rows = numberedNotes(prefix, count)
          await notes.bulkInsert(sourceOf(rows))
          saved.push(...textsOf(rows))
        }
        const failingInsert = (): Promise<unknown> => notes.bulkInsert(sourceOf(rowsWithLookup('refused', 100, findOne)))

        await inTransaction(async () => {
          for (let round = 0; round < 50; round++) {
            await insertRows(`first ${round}`, 20)
            await note(`between ${round}`)
            saved.push(`between ${round}`)
            codes.push(await codeOf(target.scope.transaction(failingInsert)))
            await insertRows(`second ${round}`, 20)
            await insertRows(`third ${round}`, 1)
          }
        })

        expect(codes).toEqual(Array.from({ length: 50 }, () => 'ERR_BULK_INSERT_OPEN'))
        await expectSaved(saved)
      },
      TEST_MS
    )

    it('inside a nested transaction the rule is the same, and the outer one goes on', async () => {
      const codes: string[] = []

      await inTransaction(async () => {
        const source = sourceOf(rowsWithLookup('refused', 300, findOne))
        codes.push(await codeOf(target.scope.transaction(() => repository().bulkInsert(source))))
        await note('outer')
      })

      expect(codes).toEqual(['ERR_BULK_INSERT_OPEN'])
      await expectSaved(['outer'])
    })

    it.each(callbackEnds)('not awaited, and its first row comes after the callback has %s: it is refused, and no row is saved', async (_how, end) => {
      const { source, goOn } = sourcePausingBefore(0, numberedNotes('row', 300))
      const seen: { insert?: Promise<Error> } = {}

      await caught(
        inTransaction(async () => {
          await note('before')
          seen.insert = rejectionOf(repository().bulkInsert(source))
          end()
        })
      )
      goOn()

      expect((await seen.insert)?.message).toBe('This transaction has ended, so this call was not sent')
      expect(await savedNotes(server)).not.toContain('row 0')
      expect(await answerOf(target, server)).toEqual(ANSWERS)
    })
  })

  it.each(callbackEnds)('asked for after the callback has %s: it is refused, and its source is not read', async (_how, end) => {
    const ended = gate()
    const seen: { insert?: Promise<Error>; isRead: boolean } = { isRead: false }
    async function* rows(): AsyncGenerator<TText> {
      seen.isRead = true
      yield* await Promise.resolve(numberedNotes('row', 3))
    }

    await caught(
      inTransaction(async () => {
        await note('before')
        seen.insert = ended.opened.then(() => rejectionOf(target.notes.bulkInsert(sourceOf(rows()))))
        end()
      })
    )
    ended.open()

    expect((await seen.insert)?.message).toBe('This transaction has ended, so this call was not sent')
    expect(seen.isRead).toBe(false)
  })

  const holds: [string, typeof holdConnectionUntil][] = [
    ['has read what it needs to know about the table', database === 'mssql' ? holdColumnsReadUntil : holdCatalogReadUntil],
    ...(library === 'Knex' ? [['gets the connection', holdConnectionUntil] as [string, typeof holdConnectionUntil]] : []),
  ]
  const lateLoads = callbackEnds.flatMap(([how, end]) => holds.map(([step, hold]) => [step, how, hold, end] as const))

  it.runIf(database === 'postgresql' || library === 'MikroORM').each(lateLoads)(
    'not awaited, and its COPY or BulkLoad %s only after the callback has %s: no row is saved outside the transaction',
    async (_step, _how, hold, end) => {
      const taking = gate()
      const ended = gate()
      const seen: { insert?: Promise<void> } = {}

      await caught(
        inTransaction(async () => {
          await note('before')
          hold(target, ended.opened, taking.open)
          seen.insert = caught(target.notes.bulkInsert(sourceOf(numberedNotes('row', 300))))
          await taking.opened
          setTimeout(ended.open, 100)
          end()
        })
      )

      await seen.insert
      expect(await savedNotes(server)).not.toContain('row 0')
      expect(await answerOf(target, server)).toEqual(ANSWERS)
    }
  )
})

describe.each(targets)('the examples of docs/bulk-insert.md for reading and writing at the same time, %s on %s', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, database], { poolSize: 2 })
  })

  afterEach(async () => {
    await target.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function* idsUpTo(last: number): AsyncGenerator<{ rowId: number }> {
    for (let rowId = 1; rowId <= last; rowId++) {
      yield await Promise.resolve({ rowId })
    }
  }

  it('a small lookup, read before the insert', async () => {
    const { scope, repositories, notes } = target

    await settledWithin(
      8000,
      scope.transaction(async () => {
        const rows = await repositories.ss_rows.findPartial<IRow>({ select: ['id', 'filler'] })
        const lengths = new Map(rows.map(({ id, filler }) => [id, filler?.length]))
        async function* found(): AsyncGenerator<TText> {
          for await (const { rowId } of idsUpTo(3000)) yield { text: `${rowId}: ${lengths.get(rowId)}` }
        }
        await notes.bulkInsert(Readable.from(found()))
      })
    )

    const saved = await savedNotes(server)
    expect(saved).toHaveLength(3000)
    expect(new Set(saved.map((text) => (text as string).split(': ')[1]))).toEqual(new Set(['100']))
  })

  describe('many rows: a stream opened before the transaction', () => {
    async function copyRows(beforeInsert: () => void): Promise<void> {
      const { scope, notes } = target
      const rows = await scope.stream(target.select({ last: 20_000 }))
      try {
        await scope.transaction(async () => {
          await notes.insert({ text: 'header' })
          beforeInsert()
          const toNote = new Transform({
            objectMode: true,
            transform: (row: IRow, _encoding, done) => done(null, { text: `row ${row.id}` }),
          })
          await notes.bulkInsert(pipeline(rows, toNote, () => undefined))
        })
      } finally {
        rows.destroy()
      }
    }

    it(
      'every row is saved',
      async () => {
        await settledWithin(
          15_000,
          copyRows(() => undefined)
        )

        const saved = await savedNotes(server)
        expect(saved).toHaveLength(20_001)
        expect(new Set(saved)).toEqual(new Set(['header', ...Array.from({ length: 20_000 }, (_value, index) => `row ${index + 1}`)]))
      },
      TEST_MS
    )

    it('an error in the transaction before the insert: nothing is saved, and both connections are free at once', async () => {
      const failure = new Error('failed before the insert')

      const error = await rejectionOf(
        copyRows(() => {
          throw failure
        })
      )
      const bothOpen = [gate(), gate()]
      const texts = ['one', 'two']
      const next = Promise.all(
        texts.map((text, index) =>
          target.scope.transaction(async () => {
            await target.notes.insert({ text })
            bothOpen[index].open()
            await Promise.all(bothOpen.map(({ opened }) => opened))
          })
        )
      )

      await settledWithin(AT_ONCE_MS, next)
      expect(error).toBe(failure)
      expect(await answerOf(target, server)).toEqual(ANSWERS)
      expect(new Set(await savedNotes(server))).toEqual(new Set(texts))
    })
  })
})
