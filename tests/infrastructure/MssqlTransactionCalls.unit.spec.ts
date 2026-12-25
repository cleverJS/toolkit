import { Knex } from 'knex'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { KnexTransactionLevel } from '../../src/infrastructure/scope/KnexTransactionLevel'

import { sleep } from './support/calls'

class SilentConnection {
  public readonly inTransaction = true
  public readonly cancel = vi.fn()
  public state = { name: 'LoggedIn' }
  #answer: () => void = () => undefined

  public readonly close = vi.fn(() => {
    this.state = { name: 'Final' }
    this.#answer()
  })

  public send(): Promise<unknown> {
    this.state = { name: 'SentClientRequest' }
    return new Promise((_resolve, reject) => {
      this.#answer = () => reject(new Error('Connection closed before request completed.'))
    })
  }
}

describe('the end of a Knex transaction on SQL Server whose callback leaves a call behind', () => {
  let connection: SilentConnection
  let transaction: Knex.Transaction

  beforeEach(() => {
    vi.useFakeTimers()
    connection = new SilentConnection()
    transaction = {
      client: {
        dialect: 'mssql',
        requestQueue: [],
        _query: () => connection.send(),
        _stream: () => connection.send(),
        acquireConnection: () => Promise.resolve(connection),
        transaction: () => undefined,
      },
    } as unknown as Knex.Transaction
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function query(): Promise<unknown> {
    const { client } = transaction as unknown as { client: { _query: (...args: unknown[]) => Promise<unknown> } }
    return client._query(connection, {})
  }

  it('a call still waits when the connection becomes free after the callback returned: the transaction ends only after that call is sent', async () => {
    const events: string[] = []
    connection.state = { name: 'SentClientRequest' }
    vi.spyOn(connection, 'send').mockImplementation(() => {
      events.push('call sent')
      return Promise.resolve()
    })

    void KnexTransactionLevel.open(transaction)
      .run(() => {
        void query()
        return sleep(3)
      })
      .then(() => events.push('transaction ended'))
    await vi.advanceTimersByTimeAsync(6)
    connection.state = { name: 'LoggedIn' }
    await vi.advanceTimersByTimeAsync(20)

    expect(events).toEqual(['call sent', 'transaction ended'])
  })

  it('a running call does not answer a cancel: the connection is closed after 15 seconds, also while the Date of the process stands still, and the transaction ends with the error of the callback', async () => {
    const thrown = new Error('callback failed')
    const seen: { error?: unknown; call?: Error } = {}
    vi.spyOn(Date, 'now').mockReturnValue(0)

    void KnexTransactionLevel.open(transaction)
      .run(() => {
        void query().catch((error: Error) => (seen.call = error))
        return Promise.reject(thrown)
      })
      .catch((error: unknown) => (seen.error = error))

    await vi.advanceTimersByTimeAsync(14_900)
    expect(connection.cancel).toHaveBeenCalled()
    expect(connection.close).not.toHaveBeenCalled()
    expect(seen).toEqual({})

    await vi.advanceTimersByTimeAsync(200)
    expect(connection.close).toHaveBeenCalledTimes(1)
    expect(seen.error).toBe(thrown)
    expect(seen.call?.message).toBe('Connection closed before request completed.')
  })
})
