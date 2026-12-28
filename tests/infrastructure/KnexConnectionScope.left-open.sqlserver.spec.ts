import { Connection } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { caught, drain, isSqlServerConfigured, itemsStream, numberedItems, outcomeOf, rejectionOf, settledWithin } from './support/calls'
import { closeKnexLedger, connectKnexLedger, IKnexLedger, openKnexLedger, seedKnexLedger } from './support/knexLedger'
import { emptySharedQueueOfKnex, openTransactions, savedCodesOnceClosed } from './support/mssqlSessions'
import { openTediousConnection } from './support/tediousConnection'

const ANSWER_MS = 4000
const TEST_MS = 20_000

interface IPooledClient {
  pool: { numUsed(): number }
  acquireConnection(): Promise<Connection>
  releaseConnection(connection: Connection): Promise<void>
}

function sorted(codes: unknown[]): unknown[] {
  return [...codes].sort((a, b) => String(a).localeCompare(String(b)))
}

describe.skipIf(!isSqlServerConfigured())('KnexRepository and KnexConnectionScope on SQL Server after other code has left a transaction open', () => {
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
    connect(1)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    emptySharedQueueOfKnex(ledger)
    await savedCodes()
  })

  function connect(poolSize: number): void {
    program = `left-open-${process.pid}-${++connected}`
    ledger = connectKnexLedger('mssql', { appName: program }, poolSize)
  }

  function savedCodes(): Promise<unknown[]> {
    return savedCodesOnceClosed(observer, ledger, program)
  }

  function client(): IPooledClient {
    return ledger.db.client as IPooledClient
  }

  async function pooledConnections(count: number): Promise<Connection[]> {
    const connections = await Promise.all(Array.from({ length: count }, () => client().acquireConnection()))
    await Promise.all(connections.map((connection) => client().releaseConnection(connection)))
    return connections
  }

  async function leaveTransactionsOpen(count: number): Promise<Connection[]> {
    const connections = await pooledConnections(count)
    for (const [index, connection] of connections.entries()) {
      await new Promise<void>((resolve, reject) => connection.beginTransaction((error) => (error ? reject(error) : resolve())))
      await ledger
        .db('kro_items')
        .insert({ code: `left${index}` })
        .connection(connection)
    }
    expect(await openTransactions(observer, program)).toBe(count)
    return connections
  }

  const insertInTransaction = (code: string, options?: { isolationLevel: 'serializable' }): Promise<unknown> =>
    settledWithin(
      ANSWER_MS,
      ledger.scope.transaction(() => ledger.items.insert({ code }), options)
    )

  it.each([
    ['without an isolation level', undefined],
    ['with an isolation level', { isolationLevel: 'serializable' as const }],
  ])(
    'a transaction %s begins on another connection, pool of one: its row is saved, the one of the open transaction is not',
    async (_name, options) => {
      const [left] = await leaveTransactionsOpen(1)

      await insertInTransaction('o1', options)

      expect(client().pool.numUsed()).toBe(0)
      expect((await pooledConnections(1))[0]).not.toBe(left)
      expect(await openTransactions(observer, program)).toBe(0)
      expect(await savedCodes()).toEqual(['o1'])
    },
    TEST_MS
  )

  it(
    '12 transactions at once on a pool whose 3 connections were all left open: all rows are saved, and the pool still has 3 places',
    async () => {
      connect(3)
      await leaveTransactionsOpen(3)
      const codes = numberedItems('o', 12).map(({ code }) => code)

      await Promise.all(codes.map((code) => insertInTransaction(code)))

      expect(client().pool.numUsed()).toBe(0)
      expect(await settledWithin(ANSWER_MS, pooledConnections(3))).toHaveLength(3)
      expect(sorted(await savedCodes())).toEqual(sorted(codes))
    },
    TEST_MS
  )

  it(
    'two plain transactions of Knex at once, each with parallel calls: every scope.transaction() that resolved has its row saved',
    async () => {
      const resolved: string[] = []
      const saved: unknown[] = []

      for (let round = 0; round < 5; round++) {
        connect(3)
        const plain = (name: string): Promise<string> =>
          outcomeOf(
            ledger.db.transaction((trx) => Promise.all(numberedItems(`${name}${round}`, 6).map((row) => trx('kro_items').insert(row)))).then()
          )
        await caught(settledWithin(ANSWER_MS, Promise.all([plain('p'), plain('q')])))

        const codes = [1, 2, 3].map((number) => `s${round}-${number}`)
        const outcomes = await Promise.all(codes.map((code) => outcomeOf(insertInTransaction(code))))
        resolved.push(...codes.filter((_code, index) => outcomes[index] === 'ok'))
        emptySharedQueueOfKnex(ledger)
        saved.push(...(await savedCodes()))
      }

      expect(resolved).not.toHaveLength(0)
      expect(saved).toEqual(expect.arrayContaining(resolved))
    },
    TEST_MS
  )

  it('bulkInsert() with BulkLoad outside a transaction, pool of one: its rows are saved', async () => {
    await leaveTransactionsOpen(1)

    await settledWithin(ANSWER_MS, ledger.items.bulkInsert(itemsStream([{ code: 'o1' }])))

    expect(client().pool.numUsed()).toBe(0)
    expect(await savedCodes()).toEqual(['o1'])
  })

  it.each<[string, () => Promise<unknown[]>]>([
    ['stream()', () => drain(ledger.items.stream({}))],
    ['scope.stream()', async () => drain(await ledger.scope.stream(ledger.scope.getConnection()('kro_items').select('*')))],
  ])('%s outside a transaction does not see the rows of the open transaction', async (_call, read) => {
    await leaveTransactionsOpen(1)

    expect(await settledWithin(ANSWER_MS, read())).toMatchObject([{ code: 'dup' }])
    expect(client().pool.numUsed()).toBe(0)
  })

  it('a connection that still runs a request of other code: the transaction fails at its begin, and the next one is saved', async () => {
    const connection = (await client().acquireConnection()) as Connection & { state: { name: string } }
    const answer = Promise.resolve(ledger.db.raw("waitfor delay '00:00:00.4'; insert into kro_items (code) values ('other')").connection(connection))
    await vi.waitFor(() => expect(connection.state.name).toBe('SentClientRequest'))
    await client().releaseConnection(connection)

    const error = await rejectionOf(insertInTransaction('o1'))
    await settledWithin(ANSWER_MS, answer)
    await insertInTransaction('o2')

    expect(error).toMatchObject({ code: 'EINVALIDSTATE' })
    expect(await savedCodes()).toEqual(['other', 'o2'])
  })

  it('without an open transaction the connection stays: transactions, failed ones too, and single calls use the same one', async () => {
    const [connection] = await pooledConnections(1)

    await insertInTransaction('o1')
    await caught(insertInTransaction('dup'))
    await insertInTransaction('o2', { isolationLevel: 'serializable' })
    await caught(ledger.items.insert({ code: 'dup' }))
    await ledger.items.insert({ code: 'o3' })
    await drain(ledger.items.stream({}))
    await ledger.items.bulkInsert(itemsStream([{ code: 'o4' }]))

    expect(client().pool.numUsed()).toBe(0)
    expect((await pooledConnections(1))[0]).toBe(connection)
    expect(await savedCodes()).toEqual(['o1', 'o2', 'o3', 'o4'])
  })
})
