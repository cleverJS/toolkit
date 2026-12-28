import { Knex } from 'knex'
import { once } from 'node:events'
import { PassThrough, Readable } from 'stream'
import { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, MockInstance, vi } from 'vitest'

import { TransactionRolledBackError } from '../../src'

import {
  caught,
  createRowsViewSql,
  firstRowOf,
  isSqlServerConfigured,
  noFailingRow,
  numberedItems,
  outcomeOf,
  rejectionOf,
  settledWithin,
  sleep,
  where,
} from './support/calls'
import { closeKnexLedger, connectKnexLedger, IKnexItem, IKnexLedger, lockParentsTable, openKnexLedger, seedKnexLedger } from './support/knexLedger'
import { emptySharedQueueOfKnex, openTransactions, savedCodesOnceClosed, untilRuns } from './support/mssqlSessions'
import { recordSqlServerSql } from './support/sentSql'
import { openTediousConnection } from './support/tediousConnection'

const ANSWER_MS = 4000
const TEST_MS = 20_000
const LONG_ROWS_VIEW = 'kro_long_rows'
const LONG_ROWS = 2_000_000

type TRows = PassThrough & AsyncIterable<IKnexItem>

function settledValueOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.catch((error: unknown) => error)
}

async function* lateRow(): AsyncGenerator<{ code: string }> {
  await sleep(100)
  yield { code: 'late' }
}

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope on SQL Server when the callback ends before its calls do, pool of one', () => {
  let admin: IKnexLedger
  let observer: Connection
  let ledger: IKnexLedger
  let program: string
  let connected = 0
  let parents: { release: () => Promise<void> } | undefined

  beforeAll(async () => {
    admin = await openKnexLedger('mssql')
    await admin.db.raw(`drop view if exists ${LONG_ROWS_VIEW}`)
    await admin.db.raw(createRowsViewSql('mssql', LONG_ROWS_VIEW, noFailingRow, LONG_ROWS))
    observer = await openTediousConnection()
  })

  afterAll(async () => {
    observer.close()
    await admin.db.raw(`drop view if exists ${LONG_ROWS_VIEW}`)
    await closeKnexLedger(admin)
  })

  beforeEach(async () => {
    await seedKnexLedger(admin)
    connect()
  })

  afterEach(async () => {
    await savedCodes()
    await unlockParents()
    emptySharedQueueOfKnex(ledger)
  })

  function connect(options: Record<string, unknown> = {}): void {
    program = `unfinished-calls-${process.pid}-${++connected}`
    ledger = connectKnexLedger('mssql', { appName: program, ...options }, 1)
  }

  function connection(): Knex {
    return ledger.scope.getConnection()
  }

  function savedCodes(): Promise<unknown[]> {
    return savedCodesOnceClosed(observer, ledger, program)
  }

  function longRows(): Readable {
    return connection()(LONG_ROWS_VIEW).select('*').stream()
  }

  async function lockParents(): Promise<void> {
    parents = await lockParentsTable(admin)
  }

  async function unlockParents(): Promise<void> {
    await parents?.release()
    parents = undefined
  }

  function isRunning(command: string): Promise<void> {
    return untilRuns(observer, program, command)
  }

  function insertWaitingForParents(parent = 1): Promise<IKnexItem> {
    return ledger.items.insert({ code: 'slow', parent_id: parent })
  }

  async function transactionLeaving<T>(leave: () => Promise<unknown>, end: () => T): Promise<T> {
    return settledWithin(
      ANSWER_MS,
      ledger.scope.transaction(async () => {
        await ledger.items.insert({ code: 'o1' })
        await leave()
        return end()
      })
    )
  }

  async function expectLeftClean(codes: string[]): Promise<void> {
    const next = await outcomeOf(settledWithin(ANSWER_MS, ledger.items.insert({ code: 'next' })))
    const open = await openTransactions(observer, program)

    expect(await savedCodes()).toEqual([...codes, 'next'])
    expect({ next, open }).toEqual({ next: 'ok', open: 0 })
  }

  const unfinishedStreams: [string, () => Promise<unknown>][] = [
    ['a raw stream was stopped with break', () => firstRowOf(longRows())],
    [
      'a raw stream was stopped with destroy()',
      async () => {
        const rows = longRows()
        await once(rows, 'readable')
        rows.destroy()
      },
    ],
    ['a raw stream is still open', () => once(longRows(), 'readable')],
  ]

  const unfinishedWrites: [string, () => Promise<unknown>][] = [
    [
      'an insert() still runs',
      async () => {
        await lockParents()
        void caught(insertWaitingForParents())
        await isRunning('INSERT')
      },
    ],
    [
      'a raw statement still runs',
      async () => {
        void caught(Promise.resolve(connection().raw("insert into kro_items (code) values ('slow'); waitfor delay '00:00:30'")))
        await isRunning('WAITFOR')
      },
    ],
    [
      'bulkInsert() still waits for its input',
      async () => {
        const input = new PassThrough({ objectMode: true }) as TRows
        numberedItems('slow', 2000).forEach((row) => input.write(row))
        void caught(ledger.items.bulkInsert(input))
        await untilRuns(observer, program, 'INSERT', 'BULK INSERT')
      },
    ],
  ]

  describe.each([
    ['XACT_ABORT OFF', false],
    ['XACT_ABORT ON', true],
  ])('%s', (_name, abortTransactionOnError) => {
    beforeEach(() => {
      connect({ abortTransactionOnError })
    })

    it.each([...unfinishedStreams, ...unfinishedWrites])(
      'the callback throws while %s: the caller gets that error, the next insert is saved, nothing of the transaction is',
      async (_what, leave) => {
        const thrown = new Error('callback failed')

        const error = await rejectionOf(
          transactionLeaving(leave, () => {
            throw thrown
          })
        )

        await expectLeftClean([])
        expect(error).toBe(thrown)
      },
      TEST_MS
    )
  })

  it.each(unfinishedStreams)(
    'the callback returns while %s: the transaction commits, the next insert is saved',
    async (_what, leave) => {
      const outcome = await outcomeOf(transactionLeaving(leave, () => undefined))

      await expectLeftClean(['o1'])
      expect(outcome).toBe('ok')
    },
    TEST_MS
  )

  it.each<[string, () => unknown]>([
    ['returns', () => undefined],
    [
      'throws',
      () => {
        throw new Error('callback failed')
      },
    ],
  ])(
    'the callback %s while a raw stream is read elsewhere: the reader gets an error, not the end of the rows',
    async (_ends, end) => {
      const events: string[] = []

      const outcome = transactionLeaving(async () => {
        const rows = longRows()
        rows.on('end', () => events.push('end'))
        rows.on('error', ({ message }: Error) => events.push(message))
        rows.on('close', () => events.push('close'))
        rows.resume()
        await once(rows, 'data')
      }, end)
      await caught(outcome)
      await vi.waitFor(() => expect(events).toContain('close'))

      expect(events[0]).toBe('The transaction ended before this stream was read to its end')
      expect(events).not.toContain('end')
    },
    TEST_MS
  )

  it(
    'the callback throws right after it made calls without await: every call is answered, none is saved',
    async () => {
      const thrown = new Error('callback failed')
      const calls: Promise<string>[] = []

      for (let turns = 0; turns < 20; turns++) {
        const error = await rejectionOf(
          transactionLeaving(
            async () => {
              calls.push(outcomeOf(ledger.items.insert({ code: `a${turns}` })))
              calls.push(outcomeOf(Promise.resolve(connection()('kro_items').insert({ code: `b${turns}` }))))
              for (let turn = 0; turn < turns; turn++) {
                await Promise.resolve()
              }
            },
            () => {
              throw thrown
            }
          )
        )
        expect(error).toBe(thrown)
      }

      expect(await settledWithin(ANSWER_MS, Promise.all(calls))).toHaveLength(40)
      await expectLeftClean([])
    },
    TEST_MS
  )

  const failingFirst: [string, string, unknown][] = [
    ['SQL Server refuses', 'dup', 'Cannot insert duplicate key'],
    ['the driver refuses before it is sent', new Date(NaN) as unknown as string, 'Invalid date'],
  ]

  describe.each(failingFirst)('the first of three parallel calls is one that %s', (_name, code, message) => {
    async function threeCalls(sent: string[], refused: Promise<Error>[]): Promise<void> {
      recordSqlServerSql((await (connection().client as Knex.Client).acquireConnection()) as Connection, sent)
      const calls = [code, 'second', 'third'].map((value) => Promise.resolve(connection().raw('insert into kro_items (code) values (?)', [value])))
      refused.push(...calls.slice(1).map(rejectionOf))
      await Promise.all(calls)
    }

    async function expectTwoRefused(refused: Promise<Error>[]): Promise<void> {
      const messages = (await Promise.all(refused)).map((error) => error.message)
      expect(messages).toEqual(Array(2).fill(expect.stringContaining('This transaction has ended, so this call was not sent')))
    }

    it(
      'the transaction rejects with its error, the other two are not sent',
      async () => {
        const sent: string[] = []
        const refused: Promise<Error>[] = []

        const error = await rejectionOf(
          transactionLeaving(
            () => threeCalls(sent, refused),
            () => undefined
          )
        )
        const sentInTransaction = [...sent]

        await expectTwoRefused(refused)
        await expectLeftClean([])
        expect(sentInTransaction).toHaveLength(1)
        expect(error.message).toContain(message)
      },
      TEST_MS
    )

    it(
      'in a nested transaction, the outer one goes on: the other two are not sent, only the nested part is rolled back',
      async () => {
        const sent: string[] = []
        const refused: Promise<Error>[] = []
        const seen: { nested?: Error } = {}

        await transactionLeaving(
          async () => {
            seen.nested = await rejectionOf(ledger.scope.transaction(() => threeCalls(sent, refused)))
            await ledger.items.insert({ code: 'o2' })
          },
          () => undefined
        )

        await expectTwoRefused(refused)
        await expectLeftClean(['o1', 'o2'])
        expect(sent.filter((sql) => sql.startsWith('insert into kro_items'))).toHaveLength(1)
        expect(seen.nested?.message).toContain(message)
      },
      TEST_MS
    )
  })

  it(
    'a nested callback throws while its call runs and a call of the outer transaction waits: that call is sent after the rollback of the nested one',
    async () => {
      const seen: { outer?: Promise<string>; nested?: Error } = {}
      const thrown = new Error('nested callback failed')

      await transactionLeaving(
        async () => {
          const outer = connection()
          seen.nested = await rejectionOf(
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'n1' })
              void caught(Promise.resolve(connection().raw("waitfor delay '00:00:30'")))
              await isRunning('WAITFOR')
              seen.outer = outcomeOf(Promise.resolve(outer('kro_items').insert({ code: 'o2' })))
              await sleep(20)
              throw thrown
            })
          )
          await seen.outer
        },
        () => undefined
      )

      await expectLeftClean(['o1', 'o2'])
      expect(seen.nested).toBe(thrown)
      expect(await seen.outer).toBe('ok')
    },
    TEST_MS
  )

  it.each([
    ['rejects with undefined', undefined],
    ['throws null', null],
  ])(
    'a nested callback %s: the nested transaction rejects, the next call of the outer one is answered, the outer one commits without the nested part',
    async (_how, reason) => {
      const seen: { nested?: Error } = {}
      const outcome = await outcomeOf(
        transactionLeaving(
          async () => {
            seen.nested = await rejectionOf(
              ledger.scope.transaction(async () => {
                await ledger.items.insert({ code: 'n1' })
                throw reason as unknown as Error
              })
            )
            await ledger.items.insert({ code: 'o2' })
          },
          () => undefined
        )
      )

      await expectLeftClean(['o1', 'o2'])
      expect(outcome).toBe('ok')
      expect(seen.nested?.message).toBe('Transaction rejected with non-error: undefined')
    },
    TEST_MS
  )

  it(
    'a transaction inside a failed nested one ends first: a waiting call of the outer transaction is still sent after the rollback of the nested one',
    async () => {
      const seen: { innermost?: Promise<Error>; outer?: Promise<string>; nested?: Error } = {}
      const thrown = new Error('nested callback failed')

      await transactionLeaving(
        async () => {
          const outer = connection()
          seen.nested = await rejectionOf(
            ledger.scope.transaction(async () => {
              seen.innermost = rejectionOf(
                ledger.scope.transaction(async () => {
                  void caught(Promise.resolve(connection().raw("waitfor delay '00:00:30'")))
                  await ledger.items.insert({ code: 'i1' })
                })
              )
              await isRunning('WAITFOR')
              seen.outer = outcomeOf(Promise.resolve(outer('kro_items').insert({ code: 'o2' })))
              await sleep(20)
              throw thrown
            })
          )
          await seen.outer
        },
        () => undefined
      )

      await expectLeftClean(['o1', 'o2'])
      expect(await seen.outer).toBe('ok')
      expect(seen.nested).toBe(thrown)
      expect((await seen.innermost)?.message).toContain('This transaction has ended, so this call was not sent')
    },
    TEST_MS
  )

  it(
    'a call of a nested transaction fails while a call of the outer one waits behind it: that call is sent after the rollback of the nested one',
    async () => {
      const seen: { outer?: Promise<string>; nested?: Error } = {}

      await transactionLeaving(
        async () => {
          const outer = connection()
          seen.nested = await rejectionOf(
            ledger.scope.transaction(async () => {
              const failing = Promise.resolve(connection().raw("waitfor delay '00:00:00.1'; insert into kro_items (code) values ('dup')"))
              seen.outer = outcomeOf(Promise.resolve(outer('kro_items').insert({ code: 'o2' })))
              await failing
            })
          )
          await seen.outer
        },
        () => undefined
      )

      expect(await seen.outer).toBe('ok')
      await expectLeftClean(['o1', 'o2'])
      expect(seen.nested?.message).toContain('Cannot insert duplicate key')
    },
    TEST_MS
  )

  it(
    'the callback returns while insert() calls nobody awaited run and wait: they finish and are saved with the transaction',
    async () => {
      const outcome = await outcomeOf(
        transactionLeaving(
          async () => {
            await lockParents()
            void caught(insertWaitingForParents())
            void caught(ledger.items.insert({ code: 'behind' }))
            await isRunning('INSERT')
            void sleep(200).then(unlockParents)
          },
          () => undefined
        )
      )

      await expectLeftClean(['o1', 'slow', 'behind'])
      expect(outcome).toBe('ok')
    },
    TEST_MS
  )

  it(
    'the callback returns right after it called insert() without await: the row is saved with the transaction',
    async () => {
      const outcome = await outcomeOf(
        transactionLeaving(
          () => Promise.resolve(void caught(ledger.items.insert({ code: 'last' }))),
          () => undefined
        )
      )

      await expectLeftClean(['o1', 'last'])
      expect(outcome).toBe('ok')
    },
    TEST_MS
  )

  it(
    'the callback returns while an insert() nobody awaited runs, and it fails: the transaction rolls back with that error as cause',
    async () => {
      const error = await rejectionOf(
        transactionLeaving(
          async () => {
            await lockParents()
            void caught(insertWaitingForParents(99))
            await isRunning('INSERT')
            void sleep(200).then(unlockParents)
          },
          () => undefined
        )
      )

      await expectLeftClean([])
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toMatchObject({ number: 547 })
    },
    TEST_MS
  )

  const updatesNobodyAwaits: [string, () => Promise<unknown>][] = [
    ['updateOne()', () => ledger.items.updateOne(where({ code: 'dup' }), { code: 'changed' })],
    ['updateById()', async () => ledger.items.updateById((await admin.items.findOne(where({ code: 'dup' })))!.id, { code: 'changed' })],
  ]

  async function refusedBehindRunningCall(update: () => Promise<unknown>): Promise<Error> {
    void caught(Promise.resolve(connection().raw("waitfor delay '00:00:00.2'")))
    await isRunning('WAITFOR')
    return rejectionOf(update())
  }

  it.each(updatesNobodyAwaits)(
    'the callback returns while an %s nobody awaited still has to send its UPDATE: that is refused, and the transaction rolls back with the refusal as cause',
    async (_call, update) => {
      const seen: { update?: Promise<Error> } = {}

      const error = await rejectionOf(
        transactionLeaving(
          () => {
            seen.update = refusedBehindRunningCall(update)
            return sleep(50)
          },
          () => undefined
        )
      )

      await expectLeftClean([])
      expect((await seen.update)?.message).toBe('This transaction has ended, so this call was not sent')
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(await seen.update)
    },
    TEST_MS
  )

  it(
    'a nested callback returns while an updateOne() nobody awaited still has to send its UPDATE: only the nested transaction rolls back',
    async () => {
      const seen: { nested?: Error } = {}

      await transactionLeaving(
        async () => {
          seen.nested = await rejectionOf(
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'n1' })
              void refusedBehindRunningCall(updatesNobodyAwaits[0][1])
              await sleep(50)
            })
          )
          await ledger.items.insert({ code: 'o2' })
        },
        () => undefined
      )

      await expectLeftClean(['o1', 'o2'])
      expect(seen.nested).toBeInstanceOf(TransactionRolledBackError)
    },
    TEST_MS
  )

  type TByHand = [string, (failure: Error) => unknown]

  const endedByHand: TByHand[] = [
    ['rollback()', (failure) => (connection() as Knex.Transaction).rollback(failure)],
    ['commit()', () => (connection() as Knex.Transaction).commit('by hand')],
  ]
  const throwsAfter: [string, number][] = [
    ['at once', 0],
    ['later', 20],
  ]

  describe.each(endedByHand)('the callback calls %s of knex itself', (how, end) => {
    async function endAndThrow(failure: Error, waitMs: number): Promise<never> {
      await caught(Promise.resolve(end(failure)))
      if (waitMs > 0) {
        await sleep(waitMs)
      }
      throw failure
    }

    it.each(throwsAfter)(
      'in a nested transaction, and throws %s: the nested call settles, the next call of the outer transaction is answered, the outer one commits',
      async (_when, waitMs) => {
        const failure = new Error('nested callback failed')
        const seen: { nested?: unknown; next?: string } = {}
        const nested = async (): Promise<unknown> => {
          await ledger.items.insert({ code: 'n1' })
          return endAndThrow(failure, waitMs)
        }

        const outcome = await outcomeOf(
          transactionLeaving(
            async () => {
              seen.nested = await settledValueOf(ledger.scope.transaction(nested))
              await sleep(waitMs + 30)
              seen.next = await outcomeOf(ledger.items.insert({ code: 'o2' }))
            },
            () => undefined
          )
        )

        await expectLeftClean(['o1', 'o2'])
        expect(seen).toEqual({ nested: how === 'commit()' ? 'by hand' : failure, next: 'ok' })
        expect(outcome).toBe('ok')
      },
      TEST_MS
    )

    it(
      'in the outermost transaction, and throws while a request of somebody else runs on the connection: that request is answered',
      async () => {
        const failure = new Error('callback failed')
        const seen: { other?: Promise<unknown> } = {}

        const settled: unknown = await settledWithin(
          ANSWER_MS,
          ledger.scope
            .transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              await caught(Promise.resolve(end(failure)))
              seen.other = Promise.resolve(ledger.db.raw("waitfor delay '00:00:00.3'; select 1 as one")).catch((error: unknown) => error)
              await isRunning('WAITFOR')
              throw failure
            })
            .catch((error: unknown) => error)
        )

        expect(await seen.other).toEqual([{ one: 1 }])
        await expectLeftClean(how === 'commit()' ? ['o1'] : [])
        expect(settled).toBe(how === 'commit()' ? 'by hand' : failure)
      },
      TEST_MS
    )
  })

  const lateCalls: [string, string, string[], () => Promise<unknown>][] = [
    ['a raw query', 'commits without it', ['o1', 'slow'], () => sleep(100).then(() => connection()('kro_items').insert({ code: 'late' }))],
    ['insert()', 'rolls back', [], () => sleep(100).then(() => ledger.items.insert({ code: 'late' }))],
    ['bulkInsert() with a late first row', 'rolls back', [], () => ledger.items.bulkInsert(Readable.from(lateRow()))],
  ]

  it.each(lateCalls)(
    '%s sent after the callback returned, while the transaction still waits for an earlier call, is refused, and the transaction %s',
    async (_call, _end, saved, late) => {
      const seen: { late?: Promise<Error> } = {}

      const outcome = await outcomeOf(
        transactionLeaving(
          async () => {
            await lockParents()
            void caught(insertWaitingForParents())
            await isRunning('INSERT')
            seen.late = rejectionOf(late())
            void sleep(300).then(unlockParents)
          },
          () => undefined
        )
      )

      await expectLeftClean(saved)
      expect(outcome).toBe(saved.length > 0 ? 'ok' : 'TransactionRolledBackError')
      expect((await seen.late)?.message).toBe('This transaction has ended, so this call was not sent')
    },
    TEST_MS
  )

  it(
    'a nested transaction is still open when the outer one ends, and fails later: it sends nothing to the connection, which another transaction uses',
    async () => {
      const thrown = new Error('callback failed')
      const seen: { nested?: Promise<Error>; rollback?: MockInstance } = {}
      let endNested: () => void = () => undefined
      const nestedGoesOn = new Promise<void>((resolve) => {
        endNested = resolve
      })

      const error = await rejectionOf(
        transactionLeaving(
          async () => {
            const tedious = (await (connection().client as Knex.Client).acquireConnection()) as Connection
            seen.rollback = vi.spyOn(tedious, 'rollbackTransaction')
            await new Promise<void>((opened) => {
              seen.nested = rejectionOf(
                ledger.scope.transaction(async () => {
                  await ledger.items.insert({ code: 'n1' })
                  opened()
                  await nestedGoesOn
                  await ledger.items.insert({ code: 'late' })
                })
              )
            })
          },
          () => {
            throw thrown
          }
        )
      )
      await ledger.scope.transaction(async () => {
        const running = connection().raw("waitfor delay '00:00:00.3'; insert into kro_items (code) values ('other')")
        const answer = outcomeOf(Promise.resolve(running))
        await isRunning('WAITFOR')
        endNested()
        await seen.nested
        expect(await answer).toBe('ok')
      })

      await expectLeftClean(['other'])
      expect(error).toBe(thrown)
      expect((await seen.nested)?.message).toBe('This transaction has ended, so this call was not sent')
      expect(seen.rollback).toHaveBeenCalledTimes(1)
    },
    TEST_MS
  )

  it(
    'a nested and the outer callback fail at once while a call of the nested one runs: the caller gets the outer error, nothing is saved',
    async () => {
      const thrown = new Error('callback failed')

      const error = await rejectionOf(
        transactionLeaving(
          () =>
            new Promise((_resolve, fail) => {
              void caught(
                ledger.scope.transaction(async () => {
                  await lockParents()
                  void caught(insertWaitingForParents())
                  await isRunning('INSERT')
                  fail(thrown)
                  throw new Error('nested callback failed')
                })
              )
            }),
          () => undefined
        )
      )

      await expectLeftClean([])
      expect(error).toBe(thrown)
    },
    TEST_MS
  )

  it.each([...unfinishedStreams, ...unfinishedWrites])(
    'a nested callback throws while %s, the outer one goes on: only the nested part is rolled back',
    async (_what, leave) => {
      const thrown = new Error('nested callback failed')
      const seen: { nested?: Error } = {}

      const outcome = await outcomeOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            seen.nested = await rejectionOf(
              ledger.scope.transaction(async () => {
                await ledger.items.insert({ code: 'n1' })
                await leave()
                throw thrown
              })
            )
            await ledger.items.insert({ code: 'o2' })
          })
        )
      )

      await expectLeftClean(['o1', 'o2'])
      expect(outcome).toBe('ok')
      expect(seen.nested).toBe(thrown)
    },
    TEST_MS
  )
})
