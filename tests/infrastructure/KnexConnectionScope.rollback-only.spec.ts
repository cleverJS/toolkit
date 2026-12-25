import { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IBulkInsertStrategy, TransactionRolledBackError } from '../../src'
import { FallbackBulkInsertStrategy } from '../../src/knex'

import {
  caught,
  drain,
  failingRowOn,
  firstRowOf,
  forEachRow,
  isSqlServerConfigured,
  itemsStream,
  itemsStreamFailingAfter,
  noFailingRow,
  numberedItems,
  outcomeOf,
  rejectionOf,
  settledWithin,
  sleep,
  where,
} from './support/calls'
import {
  closeKnexLedger,
  committedCodes,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  itemsKeyedBy,
  itemsThrough,
  lockParentsTable,
  openKnexLedger,
  rowsInTransaction,
  seedKnexLedger,
  statementsWith,
  TDatabase,
  withRowsView,
} from './support/knexLedger'

type TFailureName = 'unique' | 'foreign key' | 'conversion'
type TCall = (ledger: IKnexLedger, o1: IKnexItem) => Promise<unknown>

interface IFailure {
  raise: (ledger: IKnexLedger) => Promise<unknown>
  onPostgreSql: Record<string, unknown>
  onSqlServer: Record<string, unknown>
}

const failures: Record<TFailureName, IFailure> = {
  unique: {
    raise: ({ items }) => items.insert({ code: 'dup' }),
    onPostgreSql: { code: '23505' },
    onSqlServer: { number: 2601 },
  },
  'foreign key': {
    raise: ({ items }) => items.insert({ code: 'fk', parent_id: 999 }),
    onPostgreSql: { code: '23503' },
    onSqlServer: { number: 547 },
  },
  conversion: {
    raise: ({ items }) => items.insert({ code: 'conv', qty: 'abc' as unknown as number }),
    onPostgreSql: { code: '22P02' },
    onSqlServer: { number: 245 },
  },
}

function firstErrorOf(failure: IFailure, database: TDatabase): Record<string, unknown> {
  return database === 'mssql' ? failure.onSqlServer : failure.onPostgreSql
}

const failingCalls: Record<string, TCall> = {
  count: ({ items }) => items.count(where({ qty: 'abc' })),
  findAll: ({ items }) => items.findAll({ condition: where({ qty: 'abc' }) }),
  findPartial: ({ items }) => items.findPartial({ condition: where({ qty: 'abc' }), select: ['code'] }),
  findOne: ({ items }) => items.findOne(where({ qty: 'abc' })),
  findById: ({ items }) => items.findById('abc'),
  insert: ({ items }) => items.insert({ code: 'dup' }),
  insertMany: ({ items }) => items.insertMany([{ code: 'm1' }, { code: 'dup' }]),
  updateOne: ({ items }) => items.updateOne(where({ code: 'o1' }), { code: 'dup' }),
  updateById: ({ items }, o1) => items.updateById(o1.id, { code: 'dup' }),
  update: ({ items }) => items.update(where({ code: 'o1' }), { code: 'dup' }),
  delete: ({ items }) => items.delete(where({ qty: 'abc' })),
  deleteById: ({ items }) => items.deleteById('abc'),
  stream: ({ items }) => drain(items.stream({ condition: where({ qty: 'abc' }) })),
  bulkInsert: ({ items }) => items.bulkInsert(itemsStream([{ code: 'b1' }, { code: 'dup' }])),
}

const validCalls: Record<string, TCall> = {
  count: ({ items }) => items.count(),
  findAll: ({ items }) => items.findAll(),
  findPartial: ({ items }) => items.findPartial({ select: ['code'] }),
  findOne: ({ items }) => items.findOne(where({ code: 'dup' })),
  findById: ({ items }, o1) => items.findById(o1.id),
  insert: ({ items }) => items.insert({ code: 'r1' }),
  insertMany: ({ items }) => items.insertMany([{ code: 'r2' }]),
  updateOne: ({ items }) => items.updateOne(where({ code: 'o1' }), { qty: 1 }),
  updateById: ({ items }, o1) => items.updateById(o1.id, { qty: 1 }),
  update: ({ items }) => items.update(where({ code: 'o1' }), { qty: 1 }),
  delete: ({ items }) => items.delete(where({ code: 'o1' })),
  deleteById: ({ items }, o1) => items.deleteById(o1.id),
  stream: async ({ items }) => drain(items.stream({})),
  bulkInsert: ({ items }) => items.bulkInsert(itemsStream([{ code: 'r3' }])),
}

const callsThatWaitForALock: Record<string, (ledger: IKnexLedger) => Promise<unknown>> = {
  findAll: ({ parents }) => parents.findAll(),
  stream: ({ parents }) => drain(parents.stream({})),
}

const twoServerErrorsStrategy: IBulkInsertStrategy<Knex> = {
  execute: async (knex) => {
    await knex.raw("raiserror('first', 16, 1); raiserror('second', 16, 1)")
    return 0
  },
}

function containedBySavepoint(database: TDatabase): [string, IFailure][] {
  return Object.entries(failures).filter(([name]) => name !== 'conversion' || database === 'postgresql')
}

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope rollback-only transactions on SQL Server', () => {
  rollbackOnlySuite('mssql')
})

describe('KnexConnectionScope rollback-only transactions on PostgreSQL', () => {
  rollbackOnlySuite('postgresql')
})

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope rollback-only on SQL Server: streams, bulk insert, deeper nesting', () => {
  beyondSingleStatementsSuite('mssql')
})

describe('KnexConnectionScope rollback-only on PostgreSQL: streams, bulk insert, deeper nesting', () => {
  beyondSingleStatementsSuite('postgresql')
})

function beyondSingleStatementsSuite(database: TDatabase): void {
  const unreadRowFailure = failingRowOn(database)
  let ledger: IKnexLedger

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return ledger.scope.transaction(fn)
  }

  function innermostFailingOn(failure: IFailure): Promise<unknown> {
    return ledger.scope.transaction(async () => {
      await ledger.items.insert({ code: 'o3' })
      await failure.raise(ledger)
    })
  }

  function middleCatchingInnermost(failure: IFailure): Promise<unknown> {
    return ledger.scope.transaction(async () => {
      await ledger.items.insert({ code: 'o2' })
      await caught(innermostFailingOn(failure))
      await ledger.items.insert({ code: 'o4' })
    })
  }

  function threeLevelsFailingOn(failure: IFailure): Promise<unknown> {
    return inTransaction(async () => {
      await ledger.items.insert({ code: 'o1' })
      await caught(middleCatchingInnermost(failure))
      await ledger.items.insert({ code: 'o5' })
    })
  }

  beforeAll(async () => {
    ledger = await openKnexLedger(database)
  })

  afterAll(async () => {
    await closeKnexLedger(ledger)
  })

  beforeEach(async () => {
    await seedKnexLedger(ledger)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a bulkInsert whose input fails after its first batch was sent fails the transaction: none of its rows are committed', async () => {
    const input = new Error('input failed')
    const seen: { rejection?: Error; rows?: number } = {}
    const batched = itemsThrough(ledger, new FallbackBulkInsertStrategy())

    const error = await rejectionOf(
      inTransaction(async () => {
        await ledger.items.insert({ code: 'o1' })
        seen.rejection = await rejectionOf(batched.bulkInsert(itemsStreamFailingAfter(1200, input)))
        seen.rows = await rowsInTransaction(ledger)
      })
    )

    expect(seen.rejection).toBe(input)
    expect(seen.rows).toBe(1002)
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(input)
    expect(await committedCodes(ledger)).toEqual([])
  })

  for (const [name, call] of Object.entries(callsThatWaitForALock)) {
    it.runIf(database === 'mssql')(
      `a ${name} that hits the client request timeout while it waits for a lock fails the transaction: nothing is committed`,
      async () => {
        const impatient = connectKnexLedger(database, { requestTimeout: 1500 })
        const lock = await lockParentsTable(ledger)
        const seen: { rejection?: Error; outcome?: string } = {}
        try {
          seen.outcome = await outcomeOf(
            impatient.scope.transaction(async () => {
              await impatient.items.insert({ code: 'o1' })
              seen.rejection = await rejectionOf(call(impatient))
            })
          )
        } finally {
          await lock.release()
          await impatient.db.destroy()
        }

        expect(seen.rejection).toMatchObject({ code: 'ETIMEOUT' })
        expect(seen.outcome).toBe('TransactionRolledBackError')
        expect(await committedCodes(ledger)).toEqual([])
      }
    )
  }

  it.runIf(database === 'mssql')(
    'one statement that gets two errors from SQL Server: the caller gets them unchanged, the transaction error names the first one as cause',
    async () => {
      const seen: { rejection?: unknown } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          seen.rejection = await rejectionOf(itemsThrough(ledger, twoServerErrorsStrategy).bulkInsert(itemsStream([{ code: 'b1' }])))
        })
      )

      expect(seen.rejection).toBeInstanceOf(AggregateError)
      expect((seen.rejection as AggregateError).errors).toHaveLength(2)
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe((seen.rejection as AggregateError).errors[0])
      expect(error.cause).toMatchObject({ number: 50000, message: 'first' })
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.each(containedBySavepoint(database))(
    'three levels deep, a %s error in the innermost transaction is caught one level up: o1, o2, o4 and o5 are committed (regression guard)',
    async (_name, failure) => {
      await threeLevelsFailingOn(failure)

      expect(await committedCodes(ledger)).toEqual(['o1', 'o2', 'o4', 'o5'])
    }
  )

  it.runIf(database === 'mssql')(
    'three levels deep, a conversion error in the innermost transaction ends the whole transaction on SQL Server: o4 and o5 are refused and not sent, nothing is committed',
    async () => {
      const error = await rejectionOf(threeLevelsFailingOn(failures.conversion))

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(failures.conversion.onSqlServer)
      expect(statementsWith(ledger, 'o4')).toEqual([])
      expect(statementsWith(ledger, 'o5')).toEqual([])
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.runIf(database === 'mssql')(
    'when the @@trancount check after a failed nested transaction fails itself, the outer transaction counts as ended: o3 is refused and not sent, nothing is committed',
    async () => {
      const error = await rejectionOf(
        inTransaction(async () => {
          const outer = ledger.scope.getConnection()
          const raw = outer.raw.bind(outer) as (...args: unknown[]) => unknown
          vi.spyOn(outer, 'raw').mockImplementation(((...args: unknown[]) =>
            String(args[0]).includes('@@trancount') ? Promise.reject(new Error('check failed')) : raw(...args)) as never)
          await ledger.items.insert({ code: 'o1' })
          await caught(
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o2' })
              await failures.unique.raise(ledger)
            })
          )
          await ledger.items.insert({ code: 'o3' })
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(failures.unique.onSqlServer)
      expect(statementsWith(ledger, 'o3')).toEqual([])
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it('a stream consumer that stops after the first of many rows frees the transaction: the next call runs', async () => {
    await ledger.items.bulkInsert(itemsStream(numberedItems('s', 3000)))

    const counted = await settledWithin(
      3000,
      inTransaction(async () => {
        await firstRowOf(ledger.items.stream({}))
        return ledger.items.count()
      })
    )

    expect(counted).toBe(3001)
  })

  it('a stream consumer calls another method of the same transaction while it reads a short stream: the call completes (regression guard)', async () => {
    const counts: number[] = []

    await settledWithin(
      3000,
      inTransaction(() =>
        forEachRow(ledger.items.stream({}), async () => {
          counts.push(await ledger.items.count())
        })
      )
    )

    expect(counts).toEqual([1])
  })

  it('a stream stopped after its first row, whose query fails on a row it did not read, is read to the end: the transaction fails with that error as cause, nothing is committed', async () => {
    const error = await withRowsView(ledger, unreadRowFailure.value, (rows) =>
      rejectionOf(
        settledWithin(
          5000,
          inTransaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            await firstRowOf(rows.stream({}))
          })
        )
      )
    )

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toMatchObject(unreadRowFailure.firstError)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a stream stopped after its first row, whose query fails on a row it did not read, then a write: the write is refused and not sent, nothing is committed', async () => {
    const error = await withRowsView(ledger, unreadRowFailure.value, (rows) =>
      rejectionOf(
        settledWithin(
          5000,
          inTransaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            await firstRowOf(rows.stream({}))
            await ledger.items.insert({ code: 'o2' })
          })
        )
      )
    )

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toMatchObject(unreadRowFailure.firstError)
    expect(statementsWith(ledger, 'o2')).toEqual([])
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a stream stopped after its first row, whose query has no failing row, then a write: the transaction goes on, o1 and o2 are committed', async () => {
    await withRowsView(ledger, noFailingRow, (rows) =>
      settledWithin(
        5000,
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await firstRowOf(rows.stream({}))
          await ledger.items.insert({ code: 'o2' })
        })
      )
    )

    expect(await committedCodes(ledger)).toEqual(['o1', 'o2'])
  })

  it('a stream stopped after its first row, then the callback throws: the stream is read to the end before the rollback, the caller gets that error, nothing is committed', async () => {
    const thrown = new Error('callback failed')

    const error = await withRowsView(
      ledger,
      noFailingRow,
      (rows) =>
        rejectionOf(
          settledWithin(
            5000,
            inTransaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              await firstRowOf(rows.stream({}))
              throw thrown
            })
          )
        ),
      5000
    )

    expect(error).toBe(thrown)
    expect(await settledWithin(3000, committedCodes(ledger))).toEqual([])
  })

  it('a stream that is never read is read to the end before the commit: o1 is committed', async () => {
    await withRowsView(
      ledger,
      noFailingRow,
      (rows) =>
        settledWithin(
          5000,
          inTransaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            rows.stream({})
          })
        ),
      5000
    )

    expect(await committedCodes(ledger)).toEqual(['o1'])
  })

  it('a stream that is never read, whose query fails on a later row: the transaction fails with that error as cause, nothing is committed', async () => {
    const error = await withRowsView(ledger, unreadRowFailure.value, (rows) =>
      rejectionOf(
        settledWithin(
          5000,
          inTransaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            rows.stream({})
          })
        )
      )
    )

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toMatchObject(unreadRowFailure.firstError)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it.each([
    ['fails on a later row', unreadRowFailure.value, 'TransactionRolledBackError', []],
    ['has no failing row', noFailingRow, 'ok', ['o1']],
  ])(
    'a stream still being read when the callback returns, whose query %s, is read to the end before the commit check: the reader gets an error',
    async (_name, value, outcome, committed) => {
      const seen: { reader?: Promise<Error> } = {}

      const transaction = await withRowsView(ledger, value, (rows) =>
        outcomeOf(
          settledWithin(
            5000,
            inTransaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              seen.reader = rejectionOf(drain(rows.stream({})))
            })
          )
        )
      )

      expect(transaction).toBe(outcome)
      expect(await seen.reader).toBeInstanceOf(Error)
      expect(await committedCodes(ledger)).toEqual(committed)
    }
  )

  it.runIf(database === 'postgresql')(
    'outside a transaction a stream stopped after its first row is closed at once: most of its rows are never computed (regression guard)',
    async () => {
      const computed = await rowsComputedByStreamStoppedAfterFirstRow((use) => use())

      expect(computed).toBeLessThan(1000)
    }
  )

  it.runIf(database === 'postgresql')(
    'inside a transaction a stream stopped after its first row is read to the end: every row is computed',
    async () => {
      const computed = await rowsComputedByStreamStoppedAfterFirstRow(inTransaction)

      expect(computed).toBe(50000)
    }
  )

  async function rowsComputedByStreamStoppedAfterFirstRow(around: (use: () => Promise<void>) => Promise<void>): Promise<number> {
    await ledger.db.raw('create sequence kro_rows_seq')
    try {
      await withRowsView(
        ledger,
        "nextval('kro_rows_seq')",
        async (rows) => {
          await around(async () => {
            await firstRowOf(rows.stream({}))
          })
          await sleep(300)
        },
        50000
      )
      const result = await ledger.db.raw<{ rows: { last_value: string }[] }>('select last_value from kro_rows_seq')
      return Number(result.rows[0].last_value)
    } finally {
      await ledger.db.raw('drop sequence if exists kro_rows_seq')
    }
  }
}

function rollbackOnlySuite(database: TDatabase): void {
  let ledger: IKnexLedger

  function inTransaction<T>(fn: () => Promise<T>): Promise<T> {
    return ledger.scope.transaction(fn)
  }

  beforeAll(async () => {
    ledger = await openKnexLedger(database)
  })

  afterAll(async () => {
    await closeKnexLedger(ledger)
  })

  beforeEach(async () => {
    await seedKnexLedger(ledger)
  })

  it.each(Object.entries(failures))(
    'a %s error caught, no more writes: the caller gets the error unchanged, the transaction fails with it as cause, nothing is committed',
    async (_name, failure) => {
      const seen: { first?: Error } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          seen.first = await rejectionOf(failure.raise(ledger))
        })
      )

      expect(seen.first).toMatchObject(firstErrorOf(failure, database))
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(seen.first)
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.each(Object.entries(failures))(
    'a %s error caught, then another write: that write is refused and not sent, nothing is committed',
    async (_name, failure) => {
      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await caught(failure.raise(ledger))
          await ledger.items.insert({ code: 'o2' })
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(firstErrorOf(failure, database))
      expect(statementsWith(ledger, 'o2')).toEqual([])
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.each(Object.entries(failures))(
    'a %s error rethrown: the caller gets that same error, nothing is committed (regression guard)',
    async (_name, failure) => {
      const seen: { first?: Error } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await failure.raise(ledger).catch((first: Error) => {
            seen.first = first
            throw first
          })
        })
      )

      expect(seen.first).toMatchObject(firstErrorOf(failure, database))
      expect(error).toBe(seen.first)
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.each(containedBySavepoint(database))(
    'a nested transaction fails on a %s error and is caught, the outer one writes on: o1 and o3 are committed (regression guard)',
    async (_name, failure) => {
      await inTransaction(async () => {
        await ledger.items.insert({ code: 'o1' })
        await caught(
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o2' })
            await failure.raise(ledger)
          })
        )
        await ledger.items.insert({ code: 'o3' })
      })

      expect(await committedCodes(ledger)).toEqual(['o1', 'o3'])
    }
  )

  it.each(containedBySavepoint(database))(
    'a %s error caught inside a nested transaction rolls back only that one: it fails with the error as cause, o1 and o3 are committed',
    async (_name, failure) => {
      const seen: { nested?: Error } = {}

      await inTransaction(async () => {
        await ledger.items.insert({ code: 'o1' })
        seen.nested = await rejectionOf(
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o2' })
            await caught(failure.raise(ledger))
          })
        )
        await ledger.items.insert({ code: 'o3' })
      })

      expect(seen.nested).toBeInstanceOf(TransactionRolledBackError)
      expect(seen.nested?.cause).toMatchObject(firstErrorOf(failure, database))
      expect(await committedCodes(ledger)).toEqual(['o1', 'o3'])
    }
  )

  it.runIf(database === 'mssql')(
    'a nested transaction fails on a conversion error, which ends the whole transaction on SQL Server: o3 is refused and not sent, nothing is committed',
    async () => {
      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await caught(
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o2' })
              await failures.conversion.raise(ledger)
            })
          )
          await ledger.items.insert({ code: 'o3' })
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(failures.conversion.onSqlServer)
      expect(statementsWith(ledger, 'o3')).toEqual([])
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it.runIf(database === 'mssql')(
    'a conversion error caught inside a nested transaction still ends the whole transaction on SQL Server: the outer error names the conversion error as cause',
    async () => {
      const error = await rejectionOf(
        inTransaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await caught(
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o2' })
              await caught(failures.conversion.raise(ledger))
            })
          )
          await ledger.items.insert({ code: 'o3' })
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject(failures.conversion.onSqlServer)
      expect(error.cause).not.toBeInstanceOf(TransactionRolledBackError)
      expect(statementsWith(ledger, 'o3')).toEqual([])
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it('"update, else insert": a not-found update caught inside a transaction lets the insert commit (regression guard)', async () => {
    await inTransaction(async () => {
      await ledger.items.insert({ code: 'o1' })
      await expect(ledger.items.updateOne(where({ code: 'o2' }), { qty: 2 })).rejects.toThrow('Entity to update not found')
      await ledger.items.insert({ code: 'o2', qty: 2 })
    })

    expect(await committedCodes(ledger)).toEqual(['o1', 'o2'])
  })

  it('a knex error raised before the statement is sent (an undefined binding) fails the transaction: the update is not sent, nothing is committed', async () => {
    const seen: { first?: Error } = {}
    const keyedByMissingColumn = itemsKeyedBy(ledger, ['no_such_column'])

    const error = await rejectionOf(
      inTransaction(async () => {
        await ledger.items.insert({ code: 'o1' })
        seen.first = await rejectionOf(keyedByMissingColumn.updateOne(where({ code: 'o1' }), { qty: 1 }))
      })
    )

    expect(seen.first?.message).toContain('Undefined binding(s) detected')
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(seen.first)
    expect(ledger.sent.filter((statement) => statement.sql.startsWith('update'))).toEqual([])
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('an error thrown by the callback itself and caught inside does not fail the transaction (regression guard)', async () => {
    await inTransaction(async () => {
      await ledger.items.insert({ code: 'o1' })
      await caught(Promise.reject(new Error('not from the database')))
      await ledger.items.insert({ code: 'o2' })
    })

    expect(await committedCodes(ledger)).toEqual(['o1', 'o2'])
  })

  it('parallel calls, one fails and the caller catches it: nothing is committed, the transaction fails with that error as cause', async () => {
    const error = await rejectionOf(
      inTransaction(async () => {
        await caught(Promise.all([ledger.items.insert({ code: 'o1' }), ledger.items.insert({ code: 'dup' })]))
      })
    )

    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toMatchObject(firstErrorOf(failures.unique, database))
    expect(await committedCodes(ledger)).toEqual([])
  })

  it.each(Object.entries(failingCalls))(
    '%s failing on a database error inside a transaction: the transaction fails with that error as cause, nothing is committed',
    async (_name, call) => {
      const seen: { first?: Error } = {}

      const error = await rejectionOf(
        inTransaction(async () => {
          const o1 = await ledger.items.insert({ code: 'o1' })
          seen.first = await rejectionOf(call(ledger, o1))
        })
      )

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(seen.first)
      expect(await committedCodes(ledger)).toEqual([])
    }
  )

  it('after a database error was caught, every repository method throws TransactionRolledBackError at once and sends nothing', async () => {
    const seen: { outcomes: [string, string][]; sent: unknown[] } = { outcomes: [], sent: [] }

    await rejectionOf(
      inTransaction(async () => {
        const o1 = await ledger.items.insert({ code: 'o1' })
        await caught(ledger.items.insert({ code: 'dup' }))
        ledger.sent.length = 0
        for (const [name, call] of Object.entries(validCalls)) {
          seen.outcomes.push([name, await outcomeOf(call(ledger, o1))])
        }
        seen.sent = [...ledger.sent]
      })
    )

    expect(seen.outcomes).toEqual(Object.keys(validCalls).map((name) => [name, 'TransactionRolledBackError']))
    expect(seen.sent).toEqual([])
  })

  it('a nested transaction opened after a caught database error is refused like any other call: no savepoint and no write is sent', async () => {
    const seen: { nested?: Error; sent?: unknown[] } = {}

    await caught(
      inTransaction(async () => {
        await caught(ledger.items.insert({ code: 'dup' }))
        ledger.sent.length = 0
        seen.nested = await rejectionOf(ledger.scope.transaction(() => ledger.items.insert({ code: 'n1' })))
        seen.sent = [...ledger.sent]
      })
    )

    expect(seen.nested).toBeInstanceOf(TransactionRolledBackError)
    expect(seen.sent).toEqual([])
  })

  it('outside a transaction a failed call refuses nothing: the next write is saved (regression guard)', async () => {
    await expect(ledger.items.insert({ code: 'dup' })).rejects.toMatchObject(firstErrorOf(failures.unique, database))
    await ledger.items.insert({ code: 'o1' })

    expect(await committedCodes(ledger)).toEqual(['o1'])
  })
}
