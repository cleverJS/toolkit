import { Knex } from 'knex'
import { Connection, ISOLATION_LEVEL, Request } from 'tedious'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IsolationLevel } from '../../src'
import { KnexConnectionScope } from '../../src/knex'

import { caught, isSqlServerConfigured, outcomeOf, rejectionOf, settledWithin } from './support/calls'
import { closeKnexLedger, committedCodes, connectKnexLedger, IKnexLedger, openKnexLedger, seedKnexLedger, TDatabase } from './support/knexLedger'

interface ISession {
  id: number
  level: string
}

const ANSWER_MS = 4000
const CLOSE_MS = 1500
const serializable = { isolationLevel: 'serializable' } as const

const sessionSql: Record<TDatabase, string> = {
  postgresql: "select pg_backend_pid() as id, current_setting('transaction_isolation') as level",
  mssql: `select session_id as id, case transaction_isolation_level
      when 1 then 'read uncommitted' when 2 then 'read committed' when 3 then 'repeatable read' when 4 then 'serializable' end as level
    from sys.dm_exec_sessions where session_id = @@spid`,
}

describe.skipIf(!isSqlServerConfigured())('KnexConnectionScope on SQL Server, transactions with an isolation level, pool of one', () => {
  isolationLevelSuite('mssql')
})

describe('KnexConnectionScope on PostgreSQL, transactions with an isolation level, pool of one', () => {
  isolationLevelSuite('postgresql')
})

function isolationLevelSuite(database: TDatabase): void {
  let admin: IKnexLedger
  let ledger: IKnexLedger

  beforeAll(async () => {
    admin = await openKnexLedger(database)
  })

  afterAll(async () => {
    await closeKnexLedger(admin)
  })

  beforeEach(async () => {
    await seedKnexLedger(admin)
    ledger = connectKnexLedger(database, {}, 1)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await caught(settledWithin(CLOSE_MS, ledger.db.destroy()))
  })

  async function sessionOf(connection: Knex): Promise<ISession> {
    const result = await connection.raw<ISession[] | { rows: ISession[] }>(sessionSql[database])
    const [session] = Array.isArray(result) ? result : result.rows
    return session
  }

  function pooledSession(): Promise<ISession> {
    return settledWithin(ANSWER_MS, sessionOf(ledger.db))
  }

  function connectionsInUse(): number {
    return (ledger.db.client as { pool: { numUsed(): number } }).pool.numUsed()
  }

  async function pooledConnection(): Promise<Connection> {
    const client = ledger.db.client as Knex.Client
    const connection = (await client.acquireConnection()) as Connection
    await client.releaseConnection(connection)
    return connection
  }

  async function levelsAroundNested(scope: KnexConnectionScope): Promise<string[]> {
    const level = async (): Promise<string> => (await sessionOf(scope.getConnection())).level
    const nested = await scope.transaction(level, { isolationLevel: 'read uncommitted' })
    return [nested, await level()]
  }

  const endings: [string, () => Promise<unknown>][] = [
    ['it commits', () => ledger.items.insert({ code: 'o1' })],
    ['its callback throws', () => Promise.reject(new Error('callback failed'))],
    ['a call fails, which ends the transaction on SQL Server', () => ledger.items.insert({ code: 'o1', qty: 'abc' as unknown as number })],
  ]

  it.each(endings)('%s: the same connection is free again and has its own level', async (_how, end) => {
    const before = await pooledSession()
    const seen: { inside?: ISession } = {}

    await outcomeOf(
      ledger.scope.transaction(async () => {
        seen.inside = await sessionOf(ledger.scope.getConnection())
        await end()
      }, serializable)
    )

    expect(connectionsInUse()).toBe(0)
    expect(seen.inside).toEqual({ id: before.id, level: 'serializable' })
    expect(before.level).toBe('read committed')
    expect(await pooledSession()).toEqual(before)
  })

  it('after the transaction, the query events of knex no longer name it', async () => {
    const transactions: unknown[] = []
    await ledger.scope.transaction(() => ledger.items.insert({ code: 'o1' }), serializable)
    ledger.db.on('query', ({ __knexTxId }: { __knexTxId?: string }) => transactions.push(__knexTxId))

    await ledger.items.count()

    expect(transactions).toEqual([undefined])
  })

  it('an unknown level is refused, and the connection is free again', async () => {
    const before = await pooledSession()

    const error = await rejectionOf(ledger.scope.transaction(() => Promise.resolve(), { isolationLevel: 'strict' as IsolationLevel }))

    expect(error.message).toContain('Invalid isolationLevel')
    expect(connectionsInUse()).toBe(0)
    expect(await pooledSession()).toEqual(before)
  })

  describe.runIf(database === 'mssql')('SQL Server keeps the level on the connection', () => {
    it('a connection that was opened with a level of its own goes back to that one', async () => {
      await ledger.db.destroy()
      ledger = connectKnexLedger(database, { connectionIsolationLevel: ISOLATION_LEVEL.READ_UNCOMMITTED }, 1)
      const before = await pooledSession()

      await ledger.scope.transaction(() => ledger.items.insert({ code: 'o1' }), serializable)

      expect(before.level).toBe('read uncommitted')
      expect(await pooledSession()).toEqual(before)
    })

    it('the transaction cannot begin, but the level is set already: the caller gets the error, the same connection has its own level', async () => {
      const before = await pooledSession()
      const failure = new Error('not begun')
      const connection = await pooledConnection()
      vi.spyOn(connection, 'beginTransaction').mockImplementationOnce((callback) =>
        connection.execSqlBatch(new Request('set transaction isolation level serializable', () => callback(failure)))
      )

      const error = await rejectionOf(ledger.scope.transaction(() => Promise.resolve(), serializable))

      expect(error).toBe(failure)
      expect(connectionsInUse()).toBe(0)
      expect(await pooledSession()).toEqual(before)
    })

    it('a call that waits for the connection gets it only when its own level is back', async () => {
      const before = await pooledSession()
      const seen: { waiting?: Promise<ISession> } = {}

      await ledger.scope.transaction(async () => {
        seen.waiting = pooledSession()
        await ledger.items.insert({ code: 'o1' })
      }, serializable)

      expect(await seen.waiting).toEqual(before)
    })

    it('the level cannot be set back: the committed work stays, and the next call gets another connection', async () => {
      const connection = await pooledConnection()
      vi.spyOn(connection, 'execSqlBatch').mockImplementationOnce((request) => {
        ;(request as unknown as { callback: (error: Error) => void }).callback(new Error('not set back'))
      })

      const saved = await ledger.scope.transaction(() => ledger.items.insert({ code: 'o1' }), serializable)

      expect(saved).toMatchObject({ code: 'o1' })
      expect(connectionsInUse()).toBe(0)
      expect(await pooledSession()).toMatchObject({ level: 'read committed' })
      expect(await pooledConnection()).not.toBe(connection)
      expect(await committedCodes(admin)).toEqual(['o1'])
    })

    it('the connection is lost in the transaction: the caller gets the error of the callback, and the next call gets another connection', async () => {
      const lost = new Error('connection lost')
      const connection = await pooledConnection()

      const error = await rejectionOf(
        settledWithin(
          ANSWER_MS,
          ledger.scope.transaction(() => {
            connection.close()
            return Promise.reject(lost)
          }, serializable)
        )
      )

      expect(error).toBe(lost)
      expect(connectionsInUse()).toBe(0)
      expect(await pooledSession()).toMatchObject({ level: 'read committed' })
    })

    it('a transaction without a level sends nothing more', async () => {
      const connection = await pooledConnection()
      const sent = vi.spyOn(connection, 'execSqlBatch')

      await ledger.scope.transaction(() => ledger.items.insert({ code: 'o1' }))

      expect(sent).not.toHaveBeenCalled()
      expect(await committedCodes(admin)).toEqual(['o1'])
    })

    const inOuter: [string, () => Promise<string[]>][] = [
      ['in a transaction of the scope', () => ledger.scope.transaction(() => levelsAroundNested(ledger.scope), serializable)],
      [
        'in a knex transaction of the caller',
        () => ledger.db.transaction((outer) => levelsAroundNested(new KnexConnectionScope(outer)), serializable),
      ],
    ]

    it.each(inOuter)('%s, a nested one with another level changes nothing: the outer one keeps its level', async (_where, levels) => {
      expect(await settledWithin(ANSWER_MS, levels())).toEqual(['serializable', 'serializable'])
    })
  })
}
