import { Knex } from 'knex'
import { PassThrough, Readable } from 'stream'
import { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TransactionRolledBackError } from '../../src'
import { MSSQL_LIMITS } from '../../src/infrastructure/bulk-insert/shared/insertLimits'
import { FallbackBulkInsertStrategy } from '../../src/knex'
import { ITediousConnection } from '../../src/mikro'

import { caught, drain, isSqlServerConfigured, itemsStream, numberedItems, outcomeOf, rejectionOf, settledWithin, sleep } from './support/calls'
import {
  closeKnexLedger,
  committedCodes,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  itemsThrough,
  openKnexLedger,
  seedKnexLedger,
  statementsWith,
} from './support/knexLedger'
import { emptySharedQueueOfKnex, untilRuns } from './support/mssqlSessions'
import { firstColumnOf, openTediousConnection } from './support/tediousConnection'

const ANSWER_MS = 3000
const TEST_MS = 20_000
const CLOSE_MS = 7000

type TRows = PassThrough & AsyncIterable<IKnexItem>

const calls: Record<string, (ledger: IKnexLedger) => Promise<unknown>> = {
  'insert()': ({ items }) => items.insert({ code: 'late' }),
  'stream()': ({ items }) => drain(items.stream({})),
  'bulkInsert()': ({ items }) => items.bulkInsert(itemsStream([{ code: 'late' }])),
  'lock()': ({ scope }) => scope.lock('late', { waitMs: 0 }),
  'transaction()': ({ scope, items }) => scope.transaction(() => items.insert({ code: 'late' })),
}

const rawQueries: Record<string, (connection: Knex) => Promise<unknown>> = {
  'a raw insert': async (connection) => connection('kro_items').insert({ code: 'late' }),
  'a raw stream': (connection) => drain(connection('kro_items').select('*').stream()),
}

class OtherTransactions {
  public readonly ledger = connectKnexLedger('mssql', {}, 1)
  #stopped = false
  readonly #finished = this.#run()

  public stop(): Promise<void> {
    this.#stopped = true
    return this.#finished
  }

  async #run(): Promise<void> {
    let id = 100
    while (!this.#stopped) {
      await this.#insertParent(id)
      id += 1
    }
  }

  #insertParent(id: number): Promise<void> {
    return this.ledger.scope.transaction(async () => {
      await this.ledger.parents.insert({ id })
      await sleep(5)
    })
  }
}

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope on SQL Server when the connection of a transaction closes', () => {
  let admin: IKnexLedger
  let observer: Connection
  let ledger: IKnexLedger
  let program: string
  let connected = 0
  const closing: Promise<void>[] = []

  beforeAll(async () => {
    admin = await openKnexLedger('mssql')
    observer = await openTediousConnection()
  })

  afterAll(async () => {
    observer.close()
    await closeKnexLedger(admin)
    await Promise.all(closing)
  }, CLOSE_MS + ANSWER_MS)

  beforeEach(async () => {
    await seedKnexLedger(admin)
    program = `closed-connection-${process.pid}-${++connected}`
    ledger = connectKnexLedger('mssql', { appName: program }, 1)
  })

  afterEach(() => {
    emptySharedQueueOfKnex(ledger)
    closeInBackground(ledger)
  })

  function closeInBackground({ db }: IKnexLedger): void {
    closing.push(caught(settledWithin(CLOSE_MS, db.destroy())))
  }

  async function connectionCloses(): Promise<void> {
    const client = ledger.scope.getConnection().client as Knex.Client
    const connection = (await client.acquireConnection()) as ITediousConnection
    const [session] = await firstColumnOf(observer, `select session_id from sys.dm_exec_sessions where program_name = '${program}'`)
    await firstColumnOf(observer, `kill ${session as number}`)
    await vi.waitFor(() => expect(connection.state?.name).toBe('Final'), ANSWER_MS)
  }

  async function* rowsAfterConnectionCloses(): AsyncGenerator<{ code: string }> {
    await connectionCloses()
    yield { code: 'late' }
  }

  async function* rowsAroundTheClosing(): AsyncGenerator<{ code: string }> {
    yield* numberedItems('b', MSSQL_LIMITS.rows)
    const firstBatchIsSaved = `select count(*) from kro_items with (nolock) having count(*) > ${MSSQL_LIMITS.rows}`
    await vi.waitFor(async () => expect(await firstColumnOf(observer, firstBatchIsSaved)).toHaveLength(1), ANSWER_MS)
    await connectionCloses()
    yield* numberedItems('c', MSSQL_LIMITS.rows)
  }

  function loadWhoseConnectionCloses(): Promise<number> {
    const source = new PassThrough({ objectMode: true }) as TRows
    numberedItems('b', 2000).forEach((row) => source.write(row))
    const load = ledger.items.bulkInsert(source)
    const loadIsRunning = untilRuns(observer, program, 'INSERT', 'BULK INSERT')
    return Promise.all([load, loadIsRunning.then(connectionCloses)]).then(([rows]) => rows)
  }

  const nestedFailures: [string, () => Promise<unknown>][] = [
    ['its callback throws afterwards', () => connectionCloses().then(() => Promise.reject(new Error('own failure')))],
    ['its bulkInsert() is running', loadWhoseConnectionCloses],
  ]

  describe.each([
    ['nothing else uses SQL Server', false],
    ['other transactions of the process run at the same time', true],
  ])('%s', (_name, busy) => {
    let others: OtherTransactions | undefined

    beforeEach(() => {
      others = busy ? new OtherTransactions() : undefined
    })

    afterEach(async () => {
      if (others) {
        await caught(settledWithin(ANSWER_MS, others.stop()))
        closeInBackground(others.ledger)
      }
    })

    async function expectNothingLeftBehind(): Promise<void> {
      await settledWithin(ANSWER_MS, others?.stop() ?? Promise.resolve())
      expect(await committedCodes(admin)).toEqual([])
      expect(statementsWith(ledger, 'late')).toEqual([])
      expect(await settledWithin(ANSWER_MS, ledger.items.count())).toBe(1)
    }

    it.each(nestedFailures)(
      'in a nested transaction while %s: the nested one rejects, the outer one refuses its next call and rejects, no row is saved',
      async (_when, failingWork) => {
        const seen: { nested?: unknown; next?: Error } = {}

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              seen.nested = await rejectionOf(ledger.scope.transaction(failingWork))
              seen.next = await rejectionOf(ledger.items.insert({ code: 'late' }))
            })
          )
        )

        expect(error.message).not.toContain('still waiting')
        await expectNothingLeftBehind()
        expect(seen.nested).toBeInstanceOf(Error)
        expect(seen.next).toBeInstanceOf(TransactionRolledBackError)
        expect(seen.next?.cause).toBe(seen.nested)
      },
      TEST_MS
    )

    it.each(Object.entries(calls))(
      'between two calls of a transaction: %s is refused and not sent, the transaction refuses later calls and rejects, no row is saved',
      async (_call, call) => {
        const seen: { refused?: Error; next?: Error } = {}

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              await connectionCloses()
              seen.refused = await rejectionOf(call(ledger))
              seen.next = await rejectionOf(ledger.items.insert({ code: 'late' }))
            })
          )
        )

        expect(error.message).not.toContain('still waiting')
        await expectNothingLeftBehind()
        expect(seen.refused?.message).toBe('The connection of this transaction is closed, so this call was not sent')
        expect(seen.next).toBeInstanceOf(TransactionRolledBackError)
        expect(seen.next?.cause).toBe(seen.refused)
      },
      TEST_MS
    )

    it(
      'while bulkInsert() waits for the first row of its input: the call is refused, the transaction rejects, no row is saved',
      async () => {
        const seen: { refused?: Error } = {}

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              seen.refused = await rejectionOf(ledger.items.bulkInsert(Readable.from(rowsAfterConnectionCloses()) as unknown as TRows))
            })
          )
        )

        expect(error.message).not.toContain('still waiting')
        await expectNothingLeftBehind()
        expect(seen.refused?.message).toBe('The connection of this transaction is closed, so this call was not sent')
      },
      TEST_MS
    )

    it.each(Object.entries(rawQueries))(
      'before %s: it is refused at once, the caller of the transaction gets the error of its callback, no row is saved',
      async (_query, send) => {
        const seen: { refused?: Error } = {}
        const thrown = new Error('callback failed')

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              await connectionCloses()
              seen.refused = await rejectionOf(settledWithin(ANSWER_MS / 3, send(ledger.scope.getConnection())))
              throw thrown
            })
          )
        )

        await settledWithin(ANSWER_MS, others?.stop() ?? Promise.resolve())
        expect(await committedCodes(admin)).toEqual([])
        expect(await settledWithin(ANSWER_MS, ledger.items.count())).toBe(1)
        expect(seen.refused?.message).toContain('The connection of this transaction is closed, so this call was not sent')
        expect(error).toBe(thrown)
      },
      TEST_MS
    )

    it(
      'while a call runs and two wait: all three reject, the caller gets the error of the callback, no row is saved',
      async () => {
        const seen: { calls?: string[] } = {}
        const thrown = new Error('callback failed')

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              const connection = ledger.scope.getConnection()
              const calls = [
                outcomeOf(Promise.resolve(connection.raw("waitfor delay '00:00:30'"))),
                outcomeOf(Promise.resolve(connection('kro_items').insert({ code: 'late' }))),
                outcomeOf(ledger.items.insert({ code: 'late' })),
              ]
              await untilRuns(observer, program, 'WAITFOR')
              await connectionCloses()
              seen.calls = await Promise.all(calls)
              throw thrown
            })
          )
        )

        await settledWithin(ANSWER_MS, others?.stop() ?? Promise.resolve())
        expect(await committedCodes(admin)).toEqual([])
        expect(seen.calls).toEqual(['Error', 'Error', 'Error'])
        expect(error).toBe(thrown)
      },
      TEST_MS
    )

    it(
      'when its running call rejects: a caller that waits for the pool gets a working connection',
      async () => {
        const seen: { connection?: ITediousConnection } = {}
        const poolIsAsked = vi.spyOn(ledger.db.client as Knex.Client, 'acquireConnection')

        const transaction = ledger.scope.transaction(async () => {
          const connection = ledger.scope.getConnection()
          seen.connection = (await (connection.client as Knex.Client).acquireConnection()) as ITediousConnection
          await connection.raw("waitfor delay '00:00:30'")
        })
        const error = rejectionOf(settledWithin(ANSWER_MS, transaction))
        await untilRuns(observer, program, 'WAITFOR')
        const waiting = ledger.items.count()
        await vi.waitFor(() => expect(poolIsAsked).toHaveBeenCalledTimes(2))
        seen.connection?.close?.()

        expect((await error).message).toContain('Connection closed before request completed')
        expect(await settledWithin(ANSWER_MS, waiting)).toBe(1)
      },
      TEST_MS
    )

    it(
      'between two batches of a bulk insert with INSERT statements: the call rejects, the transaction rejects, no row is saved',
      async () => {
        const seen: { refused?: Error } = {}
        const batched = itemsThrough(ledger, new FallbackBulkInsertStrategy())

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              seen.refused = await rejectionOf(batched.bulkInsert(Readable.from(rowsAroundTheClosing()) as unknown as TRows))
            })
          )
        )

        expect(error).toBeInstanceOf(TransactionRolledBackError)
        await expectNothingLeftBehind()
        expect(seen.refused?.message).toContain('The connection of this transaction is closed, so this call was not sent')
      },
      TEST_MS
    )
  })
})
