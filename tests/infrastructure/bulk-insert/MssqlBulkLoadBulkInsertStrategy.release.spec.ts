import { EventEmitter, once } from 'node:events'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { ITediousConnection, ITediousConnectionFactory, MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import {
  closeLedger,
  committedCodes,
  IItem,
  ILedger,
  isSqlServerConfigured,
  itemsStream,
  itemsStreamFailingAfter,
  itemsThrough,
  openLedger,
  rejectionOf,
  seedLedger,
  settledWithin,
} from '../support/ledger'
import { openTediousConnection } from '../support/tediousConnection'

const ANSWER_MS = 3000

class PoolOfOne implements ITediousConnectionFactory {
  public readonly released: { connection: ITediousConnection; error: unknown; state?: string }[] = []
  readonly #events = new EventEmitter()
  #busy = false

  public constructor(private connection?: ITediousConnection) {}

  public async acquire(): Promise<ITediousConnection> {
    while (this.#busy) {
      await once(this.#events, 'released')
    }
    this.#busy = true
    this.connection ??= await openTediousConnection()
    return this.connection
  }

  public release(connection: ITediousConnection, error?: unknown): void {
    this.released.push({ connection, error, state: connection.state?.name })
    if (error) {
      this.close()
    }
    this.#busy = false
    this.#events.emit('released')
  }

  public close(): void {
    this.connection?.close?.()
    this.connection = undefined
  }
}

async function closedConnection(): Promise<ITediousConnection> {
  const connection = await openTediousConnection()
  connection.close()
  return connection
}

describe.skipIf(!isSqlServerConfigured())('MssqlBulkLoadBulkInsertStrategy over a pool of one connection', () => {
  let ledger: ILedger
  let pool: PoolOfOne

  beforeAll(async () => {
    ledger = await openLedger('mssql')
  })

  afterAll(async () => {
    await closeLedger(ledger)
  })

  beforeEach(async () => {
    await seedLedger(ledger)
  })

  afterEach(() => {
    pool.close()
  })

  function bulkInsert(...codes: string[]): Promise<number> {
    const items = itemsThrough(ledger, new MssqlBulkLoadBulkInsertStrategy({ factory: pool }))
    return items.bulkInsert(itemsStream<IItem>(codes.map((code) => ({ code }))))
  }

  it('after the pool handed out a closed connection, the next bulkInsert() gets a connection and saves its rows', async () => {
    const closed = await closedConnection()
    pool = new PoolOfOne(closed)

    const error = await rejectionOf(bulkInsert('lost'))
    const saved = await settledWithin(ANSWER_MS, bulkInsert('b1', 'b2'))

    expect(error.message).toContain('not in LoggedIn state')
    expect(pool.released[0].connection).toBe(closed)
    expect(pool.released[0].error).toBe(error)
    expect(saved).toBe(2)
    expect(await committedCodes(ledger)).toEqual(['b1', 'b2'])
  })

  it('a load the server refuses releases its connection once, with the error the caller gets', async () => {
    pool = new PoolOfOne()

    const error = await rejectionOf(bulkInsert('b1', 'dup'))

    expect(error).toMatchObject({ number: 2601 })
    expect(pool.released).toHaveLength(1)
    expect(pool.released[0].error).toBe(error)
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a load whose input fails releases its connection once, with the error the caller gets, when the connection can take the next request', async () => {
    const failure = new Error('input failed')
    pool = new PoolOfOne()
    const items = itemsThrough(ledger, new MssqlBulkLoadBulkInsertStrategy({ factory: pool }))

    const error = await rejectionOf(items.bulkInsert(itemsStreamFailingAfter<IItem>(5000, failure)))

    expect(error).toBe(failure)
    expect(pool.released).toHaveLength(1)
    expect(pool.released[0].error).toBe(failure)
    expect(pool.released[0].state).toBe('LoggedIn')
    expect(await committedCodes(ledger)).toEqual([])
  })

  it('a successful load releases its connection once, without an error', async () => {
    const connection = await openTediousConnection()
    pool = new PoolOfOne(connection)

    expect(await bulkInsert('b1', 'b2')).toBe(2)

    expect(pool.released).toHaveLength(1)
    expect(pool.released[0].connection).toBe(connection)
    expect(pool.released[0].error).toBeNull()
    expect(await committedCodes(ledger)).toEqual(['b1', 'b2'])
  })

  it('a successful load is reported as saved, also when release() fails', async () => {
    pool = new PoolOfOne()
    pool.release = () => {
      throw new Error('release failed')
    }

    expect(await bulkInsert('b1', 'b2')).toBe(2)

    expect(await committedCodes(ledger)).toEqual(['b1', 'b2'])
  })
})
