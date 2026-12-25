import { Pool } from 'pg'
import { Connection } from 'tedious'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  IMikroBulkInsertStrategy,
  ITediousConnection,
  ITediousConnectionFactory,
  MssqlBulkLoadBulkInsertStrategy,
  PostgresCopyBulkInsertStrategy,
} from '../../src/mikro'

import {
  closeLedger,
  committedCodes,
  ILedger,
  inRequest,
  isSqlServerConfigured,
  itemsStream,
  itemsThrough,
  openLedger,
  rejectionOf,
  seedLedger,
  TDatabase,
} from './support/ledger'

interface IDirectStrategy {
  strategy(fallbackInTransaction: boolean): IMikroBulkInsertStrategy
  close(): Promise<void>
}

function copyThroughOwnPool(): IDirectStrategy {
  const pool = new Pool({
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5433'),
    user: process.env.POSTGRES_USER || 'test_db',
    password: process.env.POSTGRES_PASSWORD || 'test_db',
    database: process.env.POSTGRES_DB || 'test_db',
  })
  return {
    strategy: (fallbackInTransaction) => new PostgresCopyBulkInsertStrategy({ pool, fallbackInTransaction }),
    close: () => pool.end(),
  }
}

function openTediousConnection(): Promise<ITediousConnection> {
  const connection = new Connection({
    server: process.env.MSSQL_HOST ?? 'localhost',
    authentication: { type: 'default', options: { userName: process.env.MSSQL_USER || 'sa', password: process.env.MSSQL_PASSWORD } },
    options: {
      port: parseInt(process.env.MSSQL_PORT || '1433'),
      database: process.env.MSSQL_DB || 'test_db',
      trustServerCertificate: true,
      encrypt: false,
    },
  })
  return new Promise((resolve, reject) => {
    connection.connect((error) => (error ? reject(error) : resolve(connection)))
  })
}

function bulkLoadThroughOwnConnection(): IDirectStrategy {
  const factory: ITediousConnectionFactory = {
    acquire: openTediousConnection,
    release: (connection) => connection.close?.(),
  }
  return {
    strategy: (fallbackInTransaction) => new MssqlBulkLoadBulkInsertStrategy({ factory, fallbackInTransaction }),
    close: () => Promise.resolve(),
  }
}

describe.skipIf(!isSqlServerConfigured())(
  'MikroRepository.bulkInsert with BulkLoad inside a transaction the scope did not open, on SQL Server',
  () => {
    emTransactionSuite('mssql', bulkLoadThroughOwnConnection)
  }
)

describe('MikroRepository.bulkInsert with COPY inside a transaction the scope did not open, on PostgreSQL', () => {
  emTransactionSuite('postgresql', copyThroughOwnPool)
})

function emTransactionSuite(database: TDatabase, direct: () => IDirectStrategy): void {
  let ledger: ILedger
  let strategies: IDirectStrategy

  function insertThenFail(failure: Error): () => Promise<never> {
    const items = itemsThrough(ledger, strategies.strategy(true))
    return async () => {
      await items.bulkInsert(itemsStream([{ code: 'b1' }, { code: 'b2' }]))
      await ledger.items.insert({ code: 'o1' })
      throw failure
    }
  }

  beforeAll(async () => {
    ledger = await openLedger(database)
    strategies = direct()
  })

  afterAll(async () => {
    await strategies.close()
    await closeLedger(ledger)
  })

  beforeEach(async () => {
    await seedLedger(ledger)
  })

  it('a bulkInsert in a transaction opened with orm.em.transactional() that then fails is rolled back with it: none of its rows are committed', async () => {
    const failure = new Error('work failed')

    const error = await rejectionOf(inRequest(ledger, () => ledger.orm.em.transactional(insertThenFail(failure))))

    expect(error).toBe(failure)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a bulkInsert in a scope.transaction() that then fails is rolled back with it: none of its rows are committed (regression guard)', async () => {
    const failure = new Error('work failed')

    const error = await rejectionOf(inRequest(ledger, () => ledger.scope.transaction(insertThenFail(failure))))

    expect(error).toBe(failure)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a bulkInsert in a request outside any transaction takes the direct path: it runs with fallbackInTransaction off and commits its rows (regression guard)', async () => {
    const items = itemsThrough(ledger, strategies.strategy(false))

    const count = await inRequest(ledger, () => items.bulkInsert(itemsStream([{ code: 'b1' }, { code: 'b2' }])))

    expect(count).toBe(2)
    expect(await committedCodes(ledger)).toEqual(['b1', 'b2'])
  })
}
