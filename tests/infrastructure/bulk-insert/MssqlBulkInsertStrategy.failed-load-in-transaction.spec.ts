import { PassThrough, Readable } from 'stream'
import { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, IRepositoryHooks, TransactionRolledBackError } from '../../../src'
import { IMssqlBulkInsertStrategyOptions, KnexRepository, MssqlBulkInsertStrategy } from '../../../src/knex'
import { caught, isSqlServerConfigured, numberedItems, rejectionOf, settledWithin } from '../support/calls'
import {
  closeKnexLedger,
  committedCodes,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  itemsThrough,
  openKnexLedger,
  seedKnexLedger,
} from '../support/knexLedger'
import { firstColumnOf, openTediousConnection } from '../support/tediousConnection'

const ANSWER_MS = 3000
const TEST_MS = 20_000
const LAST = 'last'

type TRows = PassThrough & AsyncIterable<IKnexItem>
type TLoad = (ledger: IKnexLedger, rowsThen: (last: () => { code: string }) => TRows, failure: Error) => Promise<number>

interface IParts {
  hooks?: IRepositoryHooks<IKnexItem>
  mapper?: Partial<IdentityMapper<IKnexItem>>
}

function itemsWith(ledger: IKnexLedger, { hooks, mapper }: IParts): KnexRepository<IKnexItem, IKnexItem, 'id'> {
  return new KnexRepository<IKnexItem, IKnexItem, 'id'>(ledger.scope, Object.assign(new IdentityMapper<IKnexItem>(), mapper), {
    table: 'kro_items',
    primary: ['id'],
    conditionRegistry: ledger.conditionRegistry,
    hooks,
  })
}

function failingOnLast(failure: Error): (item: IKnexItem) => IKnexItem {
  return (item) => {
    if (item.code === LAST) {
      throw failure
    }
    return item
  }
}

const loads: [string, TLoad][] = [
  [
    'the input stream fails',
    ({ items }, rowsThen, failure) =>
      items.bulkInsert(
        rowsThen(() => {
          throw failure
        })
      ),
  ],
  [
    'a hook fails',
    (ledger, rowsThen, failure) =>
      itemsWith(ledger, { hooks: { beforeInsert: failingOnLast(failure) } }).bulkInsert(rowsThen(() => ({ code: LAST }))),
  ],
  [
    'the mapper fails',
    (ledger, rowsThen, failure) => itemsWith(ledger, { mapper: { toEntity: failingOnLast(failure) } }).bulkInsert(rowsThen(() => ({ code: LAST }))),
  ],
]

const failures = loads.flatMap(([name, load]) => [5, 20_000].map((rows): [string, number, TLoad] => [name, rows, load]))

describe.skipIf(!isSqlServerConfigured())('a KnexRepository.bulkInsert() that fails inside a SQL Server transaction, pool of one', () => {
  let admin: IKnexLedger
  let observer: Connection
  let ledger: IKnexLedger
  let program: string
  let connected = 0

  beforeAll(async () => {
    admin = await openKnexLedger('mssql')
    observer = await openTediousConnection()
  })

  afterAll(async () => {
    observer.close()
    await closeKnexLedger(admin)
  })

  beforeEach(async () => {
    await seedKnexLedger(admin)
    connect({})
  })

  afterEach(async () => {
    for (const session of await sessionsWithOpenTransaction()) {
      await firstColumnOf(observer, `kill ${session}`)
    }
    dropRequestsLeftInKnexQueue()
    await caught(settledWithin(ANSWER_MS, ledger.db.destroy()))
  })

  function connect(options: Record<string, unknown>): void {
    program = `failed-load-${process.pid}-${++connected}`
    ledger = connectKnexLedger('mssql', { ...options, appName: program }, 1)
  }

  function dropRequestsLeftInKnexQueue(): void {
    const { requestQueue } = ledger.db.client as { requestQueue: unknown[] }
    requestQueue.length = 0
  }

  async function sessionsWithOpenTransaction(): Promise<number[]> {
    const sql = `select session_id from sys.dm_exec_sessions where program_name = '${program}' and open_transaction_count > 0`
    return (await firstColumnOf(observer, sql)) as number[]
  }

  function sessionOfRunningLoad(): Promise<number> {
    return vi.waitFor(async () => {
      const sessions = await firstColumnOf(
        observer,
        `select r.session_id from sys.dm_exec_requests r join sys.dm_exec_sessions s on s.session_id = r.session_id
         where s.program_name = '${program}' and r.command in ('INSERT', 'BULK INSERT')`
      )
      expect(sessions).toHaveLength(1)
      return sessions[0] as number
    }, ANSWER_MS)
  }

  async function rowsUnderTableLock(): Promise<unknown> {
    try {
      return (await firstColumnOf(observer, 'set lock_timeout 500; select count(*) from kro_items with (tablockx)'))[0]
    } catch (error) {
      return (error as Error).message
    }
  }

  async function answerOf(pending: Promise<unknown>): Promise<unknown> {
    try {
      return await settledWithin(ANSWER_MS, pending)
    } catch (error) {
      return error
    }
  }

  async function leftBehind(): Promise<Record<string, unknown>> {
    return {
      openTransactions: (await sessionsWithOpenTransaction()).length,
      rowsUnderTableLock: await rowsUnderTableLock(),
      nextCall: await answerOf(ledger.items.count()),
    }
  }

  function nothingButRows(rows: number): Record<string, unknown> {
    return { openTransactions: 0, rowsUnderTableLock: rows, nextCall: rows }
  }

  function rowsWhileRunningThen(count: number, last: () => { code: string }): TRows {
    async function* rows(): AsyncGenerator<{ code: string }> {
      yield* numberedItems('b', count)
      await sessionOfRunningLoad()
      yield last()
    }
    return Readable.from(rows()) as unknown as TRows
  }

  describe.each(failures)('%s after %i rows', (_name, count, load) => {
    let failure: Error

    beforeEach(() => {
      failure = new Error('own failure')
    })

    function failedLoad(): Promise<number> {
      return load(ledger, (last) => rowsWhileRunningThen(count, last), failure)
    }

    it(
      'the error leaves the callback: the transaction rolls back and rejects with that error',
      async () => {
        const answer = await answerOf(
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            await failedLoad()
          })
        )

        expect(await leftBehind()).toEqual(nothingButRows(1))
        expect(answer).toBe(failure)
      },
      TEST_MS
    )

    it(
      'the callback catches the error: the transaction ends in TransactionRolledBackError with that error as cause',
      async () => {
        const seen: { rejection?: unknown } = {}

        const answer = await answerOf(
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            seen.rejection = await rejectionOf(failedLoad())
          })
        )

        expect(await leftBehind()).toEqual(nothingButRows(1))
        expect(seen.rejection).toBe(failure)
        expect(answer).toBeInstanceOf(TransactionRolledBackError)
        expect((answer as Error).cause).toBe(failure)
      },
      TEST_MS
    )

    it(
      'in a nested transaction whose error the outer one catches: the outer one goes on and commits its own rows',
      async () => {
        const seen: { nested?: unknown } = {}

        const answer = await answerOf(
          ledger.scope.transaction(async () => {
            await ledger.items.insert({ code: 'o1' })
            seen.nested = await rejectionOf(ledger.scope.transaction(failedLoad))
            await ledger.items.insert({ code: 'o2' })
            return 'committed'
          })
        )

        expect(await leftBehind()).toEqual(nothingButRows(3))
        expect(seen.nested).toBe(failure)
        expect(answer).toBe('committed')
        expect(await committedCodes(admin)).toEqual(['o1', 'o2'])
      },
      TEST_MS
    )
  })

  describe('the input stops giving rows without an error', () => {
    let source: TRows

    beforeEach(() => {
      source = new PassThrough({ objectMode: true }) as TRows
      numberedItems('b', 2000).forEach((row) => source.write(row))
    })

    afterEach(() => {
      source.destroy()
    })

    function loadInTransaction(options: IMssqlBulkInsertStrategyOptions): Promise<unknown> {
      const items = itemsThrough(ledger, new MssqlBulkInsertStrategy(options))
      return answerOf(
        ledger.scope.transaction(async () => {
          await ledger.items.insert({ code: 'o1' })
          await items.bulkInsert(source)
        })
      )
    }

    it(
      'the timeout option ends the load: the input is destroyed and the transaction rolls back',
      async () => {
        const answer = await loadInTransaction({ timeout: 700 })

        expect(answer).toMatchObject({ code: 'ETIMEOUT' })
        expect(source.destroyed).toBe(true)
        expect(await leftBehind()).toEqual(nothingButRows(1))
      },
      TEST_MS
    )

    it(
      'the request timeout of the connection ends the load: the input is destroyed and the transaction rolls back',
      async () => {
        await ledger.db.destroy()
        connect({ requestTimeout: 700 })

        const answer = await loadInTransaction({})

        expect(answer).toMatchObject({ code: 'ETIMEOUT' })
        expect(source.destroyed).toBe(true)
        expect(await leftBehind()).toEqual(nothingButRows(1))
      },
      TEST_MS
    )

    it(
      'the connection breaks: the call rejects, the input is destroyed, the next call gets a new connection',
      async () => {
        const seen: { rejection?: unknown } = {}
        const transaction = answerOf(
          ledger.scope.transaction(async () => {
            seen.rejection = await rejectionOf(ledger.items.bulkInsert(source))
          })
        )

        await firstColumnOf(observer, `kill ${await sessionOfRunningLoad()}`)

        expect(await transaction).toMatchObject({ message: expect.not.stringContaining('still waiting') as string })
        expect(seen.rejection).toMatchObject({ code: 'ECONNRESET' })
        expect(source.destroyed).toBe(true)
        expect(await leftBehind()).toEqual(nothingButRows(1))
      },
      TEST_MS
    )
  })
})
