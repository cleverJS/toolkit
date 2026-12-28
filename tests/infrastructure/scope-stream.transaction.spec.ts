import type { Knex } from 'knex'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TransactionRolledBackError } from '../../src'

import { askForSecondRow, caught, drain, firstRowOf, forEachRow, gate, rejectionOf, settledWithin, sleep } from './support/calls'
import { TDatabase } from './support/knexLedger'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  FAILING_ROW,
  IRow,
  IServer,
  IStreamTarget,
  openServer,
  openTarget,
  ROWS,
  savedNotes,
  sentThrough,
  slowly,
  targets,
  TRows,
  wayNames,
  ways,
} from './support/streamTargets'

const TEST_MS = 30_000
const divisionByZero = { postgresql: { code: '22012' }, mssql: { number: 8134 } }

const stops: [string, (rows: TRows) => Promise<unknown>][] = [
  ['break', (rows) => firstRowOf(rows)],
  [
    'destroy()',
    async (rows) => {
      await rows[Symbol.asyncIterator]().next()
      rows.destroy()
    },
  ],
  [
    'an aborted pipeline()',
    (rows) => {
      const controller = new AbortController()
      return rejectionOf(
        pipeline(
          rows,
          slowly(1, () => controller.abort()),
          { signal: controller.signal }
        )
      )
    },
  ],
]

const settings: Record<TDatabase, [string, Record<string, unknown>][]> = {
  postgresql: [['the default settings', {}]],
  mssql: [
    ['XACT_ABORT OFF', { abortTransactionOnError: false }],
    ['XACT_ABORT ON', { abortTransactionOnError: true }],
  ],
}

const failsOnSecondRow = {
  postgresql: 'select id, ss_slow(id) as slow, 1 / (id - 2) as x from ss_rows order by id',
  mssql: 'select id, dbo.ss_slow(id) as slow, 1 / (id - 2) as x from ss_rows order by id',
}

const openCursors = {
  postgresql: "select count(*) as n from pg_cursors where name like 'toolkit%'",
  mssql: 'select count(*) as n from sys.dm_exec_cursors(@@spid)',
}

describe.each(targets)('a stream inside scope.transaction(), %s on %s, pool of one', (library, database) => {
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
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  function note(text: string): Promise<unknown> {
    return target.notes.insert({ text })
  }

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return settledWithin(10_000, target.scope.transaction(fn))
  }

  async function expectSaved(texts: string[]): Promise<void> {
    expect(await answerOf(target, server)).toEqual(ANSWERS)
    expect(await savedNotes(server)).toEqual(texts)
  }

  async function countInTransaction(statement: string): Promise<number> {
    const [row] = await target.execute(statement)
    return Number(row.n)
  }

  it('sees the uncommitted rows of the transaction, also with a query built before it', async () => {
    const text = 'select text from ss_notes order by id'
    const builtBefore = target.raw(text)

    const seen = await inTransaction(async () => {
      await note('n1')
      return [await drain(await target.scope.stream(target.raw(text))), await drain(await target.scope.stream(builtBefore))]
    })

    expect(seen).toEqual([[{ text: 'n1' }], [{ text: 'n1' }]])
    await expectSaved(['n1'])
  })

  it('the code that reads the rows is in the transaction', async () => {
    const inside = await inTransaction(async () => {
      const seen: boolean[] = []
      await pipeline(await target.scope.stream(target.select({ last: 3 })), async (rows: AsyncIterable<IRow>) => {
        for await (const { id } of rows) {
          seen[id - 1] = target.scope.isInTransaction()
        }
      })
      return seen
    })

    expect(inside).toEqual([true, true, true])
  })

  it('a transaction that failed before refuses the stream', async () => {
    const seen: { stream?: Error } = {}

    const error = await rejectionOf(
      inTransaction(async () => {
        await note('same')
        await rejectionOf(note('same'))
        seen.stream = await rejectionOf(target.scope.stream(target.select()))
      })
    )

    expect(seen.stream).toBeInstanceOf(TransactionRolledBackError)
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    await expectSaved([])
  })

  it('a stream asked for after the callback has returned is refused', async () => {
    const late: { stream?: Promise<Error> } = {}

    await inTransaction(async () => {
      await note('n1')
      late.stream = sleep(200).then(() => rejectionOf(target.scope.stream(target.select())))
    })

    expect(await late.stream).toBeInstanceOf(Error)
    await expectSaved(['n1'])
  })

  it('a stream that is not awaited when the callback returns was never sent: it is refused, and nothing is reported as saved', async () => {
    const late: { stream?: Promise<Error> } = {}

    const error = await rejectionOf(
      inTransaction(async () => {
        await note('n1')
        late.stream = rejectionOf(target.scope.stream(target.select()))
      })
    )

    const refusal = await late.stream
    expect(refusal?.message).toBe('This transaction has ended, so this call was not sent')
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(refusal)
    await expectSaved([])
  })

  it('a stream that the code stops before it is sent does not fail the transaction', async () => {
    await inTransaction(async () => {
      await note('n1')
      target.repositories.ss_rows.stream({}).destroy()
    })

    await expectSaved(['n1'])
  })

  it.runIf(library === 'Knex' && database === 'mssql')(
    'a stream that the code stops while it waits behind another call is never sent, and the transaction is saved',
    async () => {
      await target.execute('select 1 as one')
      const sent = sentThrough(target)

      await inTransaction(async () => {
        const running = target.execute("waitfor delay '00:00:00.500'")
        const rows = target.repositories.ss_rows.stream({ sort: { id: 'asc' } })
        await sleep(100)
        rows.destroy()
        await running
        await note('after')
      })

      expect(sent.some((text) => text.includes('waitfor'))).toBe(true)
      expect(sent.filter((text) => text.includes('ss_rows'))).toEqual([])
      await expectSaved(['after'])
    }
  )

  it('the callback throws while a stream is open and nobody reads it: the stream is ended, with the reason', async () => {
    const failure = new Error('the callback failed')
    const opened: { rows?: TRows } = {}

    const error = await rejectionOf(
      inTransaction(async () => {
        await note('before')
        opened.rows = await target.scope.stream(target.select())
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect(opened.rows?.destroyed).toBe(true)
    expect(await rejectionOf(drain(opened.rows as TRows))).toMatchObject({ message: 'The transaction ended before this stream was read to its end' })
    await expectSaved([])
  })

  it.runIf(library === 'Knex').each<[string, () => Promise<unknown>]>([
    ['scope.stream()', async () => drain(await target.scope.stream(target.raw('select text from ss_notes')))],
    ['repository.stream()', () => drain(target.notes.stream({}))],
    ['a nested transaction', () => target.scope.transaction(() => Promise.resolve('opened'))],
  ])('a transaction that commit() of knex has ended refuses %s, also when another one has its connection', async (_name, call) => {
    let answer: string | undefined
    const callback = async (): Promise<void> => {
      await note('mine')
      await (target.scope.getConnection() as Knex.Transaction).commit()
      const started = gate()
      const mayEnd = gate()
      const other = (target.scope as unknown as { knex: Knex }).knex.transaction(async (connection) => {
        await connection('ss_notes').insert({ text: 'of another transaction' })
        started.open()
        await mayEnd.opened
      })
      await started.opened
      answer = await call().then(String, ({ message }: Error) => message)
      mayEnd.open()
      await other
    }

    let ended: Promise<void> | undefined
    await caught(inTransaction(() => (ended = callback())))
    await settledWithin(8000, ended as Promise<void>)

    expect(answer).toBe('This transaction has ended, so this call was not sent')
  })

  const earlyStops = wayNames.flatMap((way) => settings[database].map(([setting, driver]) => [way, setting, { way, driver }] as const))

  describe.each(earlyStops)('%s of 200 000 rows, stopped after its first row, with %s', (_way, _setting, { way, driver }) => {
    beforeEach(async () => {
      await target.close()
      target = await openTarget([library, database], { driver })
    })

    async function readAndStop(stop: (rows: TRows) => Promise<unknown> = firstRowOf): Promise<void> {
      await stop(await ways[way](target, { last: ROWS }))
    }

    it.each(stops)(
      'by %s, then a write at once: both writes are saved, and no cursor was open after the second',
      async (_how, stop) => {
        const cursors = await inTransaction(async () => {
          await note('before')
          await readAndStop(stop)
          await note('after')
          return countInTransaction(openCursors[database])
        })

        expect(cursors).toBe(0)
        await expectSaved(['before', 'after'])
      },
      TEST_MS
    )

    it(
      'then the callback returns at once: the commit works',
      async () => {
        await inTransaction(async () => {
          await note('before')
          await readAndStop()
        })

        await expectSaved(['before'])
      },
      TEST_MS
    )

    it(
      'then a second stream in the same transaction: it gives all its own rows and no other',
      async () => {
        const rows = await inTransaction(async () => {
          await readAndStop()
          return drain(await ways[way](target, { first: 100_001, last: 103_000 }))
        })

        expect((rows as IRow[]).map(({ id }) => id)).toEqual(Array.from({ length: 3000 }, (_value, index) => 100_001 + index))
        await expectSaved([])
      },
      TEST_MS
    )

    it(
      'in a nested transaction: the outer one goes on, and every write is saved',
      async () => {
        const nested = async (): Promise<void> => {
          await note('nested before')
          await readAndStop()
          await note('nested after')
        }

        await inTransaction(async () => {
          await note('outer before')
          await target.scope.transaction(nested)
          await note('outer after')
        })

        await expectSaved(['outer before', 'nested before', 'nested after', 'outer after'])
      },
      TEST_MS
    )
  })

  describe.each(wayNames)('%s', (way) => {
    function read(last = ROWS): Promise<TRows> {
      return ways[way](target, { last })
    }

    it.each([1, 999, 20_000])(
      'a result of %i rows arrives whole, and the transaction goes on',
      async (last) => {
        const count = await inTransaction(async () => {
          await note('before')
          const rows = await drain(await read(last))
          await note('after')
          return rows.length
        })

        expect(count).toBe(last)
        await expectSaved(['before', 'after'])
      },
      TEST_MS
    )

    it(
      'a stream still open when the callback returns ends with an error, and the transaction commits',
      async () => {
        const seen: { reader?: Promise<Error> } = {}

        await inTransaction(async () => {
          await note('n1')
          seen.reader = rejectionOf(drain(await read()))
          await sleep(20)
        })

        expect((await seen.reader)?.message).toBe('The transaction ended before this stream was read to its end')
        await expectSaved(['n1'])
      },
      TEST_MS
    )

    it(
      'a stream nobody reads does not hold the commit',
      async () => {
        await inTransaction(async () => {
          await note('n1')
          await read()
        })

        await expectSaved(['n1'])
      },
      TEST_MS
    )

    it(
      'an error of the query makes the transaction rollback-only, also when the code catches it',
      async () => {
        const seen: { stream?: Error; next?: Error } = {}
        const readFailing = async (): Promise<unknown> => drain(await ways[way](target, { from: 'ss_failing' }))

        const error = await rejectionOf(
          inTransaction(async () => {
            await note('before')
            seen.stream = await rejectionOf(readFailing())
            seen.next = await rejectionOf(note('after'))
          })
        )

        expect(seen.stream).toMatchObject(divisionByZero[database])
        expect(seen.next).toBeInstanceOf(TransactionRolledBackError)
        expect(error).toBeInstanceOf(TransactionRolledBackError)
        expect(error.cause).toBe(seen.stream)
        await expectSaved([])
      },
      TEST_MS
    )

    it(
      'the reader throws: the caller gets its error, and nothing is saved',
      async () => {
        const failure = new Error('reader failed')
        const failing = new Writable({ objectMode: true, write: (_row, _encoding, done) => done(failure) })

        const error = await rejectionOf(
          inTransaction(async () => {
            await note('n1')
            await pipeline(await read(), failing)
          })
        )

        expect(error).toBe(failure)
        await expectSaved([])
      },
      TEST_MS
    )
  })

  it(
    'a stream stopped while the server still computes its next rows: the next write is sent when that has ended, and both are saved',
    async () => {
      await inTransaction(async () => {
        await note('before')
        const rows = await target.scope.stream(target.selectSlow())
        await askForSecondRow(rows)
        await vi.waitFor(async () => expect(await server.runningRequests(target.program)).toBe(1), { interval: 5 })
        rows.destroy()
        await note('after')
      })

      await expectSaved(['before', 'after'])
    },
    TEST_MS
  )

  it(
    'a stream stopped while the server still computes its next rows, and the callback returns: the commit works',
    async () => {
      await inTransaction(async () => {
        await note('before')
        const rows = await target.scope.stream(target.selectSlow())
        await askForSecondRow(rows)
        rows.destroy()
      })

      await expectSaved(['before'])
    },
    TEST_MS
  )

  it.each([
    ['the callback returns', false],
    ['a write follows', true],
  ])(
    'a stream stopped after its first row, while a fetch runs that will fail, and %s: nothing is reported as saved, and the cause is that error',
    async (_then, thenWrite) => {
      const error = await rejectionOf(
        inTransaction(async () => {
          await note('before')
          const rows = await target.scope.stream(target.raw(failsOnSecondRow[database]))
          await askForSecondRow(rows)
          rows.destroy()
          if (thenWrite) {
            await note('after')
          }
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(divisionByZero[database])
      await expectSaved([])
    },
    TEST_MS
  )

  it.runIf(library === 'Knex' && database === 'mssql')(
    'the server ended the transaction at a row the reader never reached: the transaction is rolled back, and says so',
    async () => {
      const endsTransaction = "cast(case when id = 4000 then 'x' else cast(id as varchar(10)) end as int) as x"

      const error = await rejectionOf(
        inTransaction(async () => {
          await note('before')
          const connection = target.scope.getConnection() as Knex
          const rows = await target.scope.stream(connection('ss_rows').select('id', connection.raw(endsTransaction)).orderBy('id'))
          await rows[Symbol.asyncIterator]().next()
          await sleep(200)
          rows.destroy()
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject({ message: 'SQL Server ended this transaction while the rows of a stream were read' })
      await expectSaved([])
    },
    TEST_MS
  )

  it(
    'the server reads a small part of the table for a stream that is stopped after its first row',
    async () => {
      const pagesRead = async (work: () => Promise<unknown>): Promise<number> => {
        const before = await server.pagesRead(target)
        await inTransaction(work)
        return (await server.pagesRead(target)) - before
      }
      await target.execute('select 1 as one')

      const whole = await pagesRead(async () => drain(await target.scope.stream(target.select())))
      const stopped = await pagesRead(async () => firstRowOf(await target.scope.stream(target.select())))

      expect(whole).toBeGreaterThan(2000)
      expect(stopped).toBeLessThan(whole / 10)
    },
    TEST_MS
  )

  it('an error on the first row rejects scope.stream() and makes the transaction rollback-only', async () => {
    const seen: { stream?: Error } = {}

    const error = await rejectionOf(
      inTransaction(async () => {
        await note('n1')
        seen.stream = await rejectionOf(target.scope.stream(target.select({ from: 'ss_failing', first: FAILING_ROW })))
      })
    )

    expect(seen.stream).toMatchObject(divisionByZero[database])
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    await expectSaved([])
  })

  it.each(wayNames)(
    'the idle limit ends a %s nobody reads: the next call runs, and the transaction commits',
    async (way) => {
      const seen: { rows?: TRows } = {}

      await inTransaction(async () => {
        seen.rows = await ways[way](target, { idleMs: 200 })
        await sleep(400)
        await note('after')
      })

      expect(seen.rows?.errored).toMatchObject({
        code: 'ERR_STREAM_IDLE',
        message: 'No row was taken for 200 ms, so the read was stopped',
      })
      await expectSaved(['after'])
    },
    TEST_MS
  )

  describe.runIf(library === 'Knex' && database === 'mssql')('knex.raw() may write, so it is read to its end', () => {
    const update = "update ss_rows set filler = 'changed' output inserted.id"

    function changing(): Promise<TRows> {
      return target.scope.stream(target.raw(update))
    }

    async function expectAllChanged(): Promise<void> {
      expect(await server.firstColumn("select count(*) from ss_rows where filler = 'changed'")).toEqual([ROWS])
      expect(await answerOf(target, server)).toEqual(ANSWERS)
    }

    afterEach(async () => {
      await server.firstColumn("update ss_rows set filler = replicate('x', 100)")
    })

    it.each(stops)(
      'stopped after its first row by %s, then a write: every row is changed, and the write is saved',
      async (_how, stop) => {
        await inTransaction(async () => {
          await stop(await changing())
          await note('after')
        })

        await expectAllChanged()
        await expectSaved(['after'])
      },
      TEST_MS
    )

    it(
      'still being read when the callback returns: the reader gets an error, and every row is changed',
      async () => {
        const seen: { reader?: Promise<Error> } = {}

        await inTransaction(async () => {
          seen.reader = rejectionOf(drain(await changing()))
        })

        expect(await seen.reader).toBeInstanceOf(Error)
        await expectAllChanged()
      },
      TEST_MS
    )

    it(
      'stopped while the driver is paused, because the rows do not fit in one batch: the rest is read, and the next write is saved',
      async () => {
        await inTransaction(async () => {
          const rows = await target.scope.stream(target.raw('select id, filler from ss_rows'))
          await vi.waitFor(() => expect(rows.readableLength).toBe(500))
          await sleep(200)
          rows.destroy()
          await note('after')
        })

        await expectSaved(['after'])
      },
      TEST_MS
    )

    it('never read: every row is changed', async () => {
      await inTransaction(changing)

      await expectAllChanged()
    })

    it('not awaited and still behind another call when the callback returns: it is refused, and nothing is reported as saved', async () => {
      const late: { stream?: Promise<Error> } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          await note('n1')
          void caught(target.execute("waitfor delay '00:00:00.3'; select 1 as one"))
          await sleep(50)
          late.stream = rejectionOf(changing())
          await sleep(50)
        })
      )

      const refusal = await late.stream
      expect(refusal?.message).toBe('This transaction has ended, so this call was not sent')
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(refusal)
      await expectSaved([])
    })

    const sendsWhatItHas = "raiserror('', 0, 1) with nowait"
    const inTwoParts = `select 1 as id; ${sendsWhatItHas}; waitfor delay '00:00:03'; select 2 as id`
    const failure = new Error('callback failed')
    const failures: [string, (rows: TRows) => Promise<void>][] = [
      ['throws after the first row', () => Promise.reject(failure)],
      [
        'throws in the loop over the rows',
        (rows) =>
          forEachRow(rows, () => {
            throw failure
          }),
      ],
      [
        'has stopped the stream, and throws',
        async (rows) => {
          rows.destroy()
          await sleep(20)
          throw failure
        },
      ],
    ]

    it.each(failures)('the callback %s: the statement is cancelled, and the rollback does not wait for its end', async (_how, fail) => {
      const started = performance.now()

      const error = await rejectionOf(
        inTransaction(async () => {
          await note('before')
          await fail(await target.scope.stream(target.raw(inTwoParts)))
        })
      )

      expect(error).toBe(failure)
      expect(performance.now() - started).toBeLessThan(1500)
      await expectSaved([])
    })

    it.each(failures)('the callback of a nested transaction %s: the statement is cancelled, and the outer one goes on', async (_how, fail) => {
      const started = performance.now()
      const nested = async (): Promise<void> => fail(await target.scope.stream(target.raw(inTwoParts)))

      await inTransaction(async () => {
        await note('before')
        const error = await rejectionOf(target.scope.transaction(nested))
        expect(error).toBe(failure)
        await note('after')
      })

      expect(performance.now() - started).toBeLessThan(1500)
      await expectSaved(['before', 'after'])
    })

    it(
      'stopped after its first row, and a later row fails: the transaction rolls back with that error as cause',
      async () => {
        const error = await rejectionOf(
          inTransaction(async () => {
            await note('before')
            await firstRowOf(await target.scope.stream(target.raw('select * from ss_failing order by id')))
          })
        )

        expect(error).toBeInstanceOf(TransactionRolledBackError)
        expect(error.cause).toMatchObject(divisionByZero.mssql)
        await expectSaved([])
      },
      TEST_MS
    )
  })
})
