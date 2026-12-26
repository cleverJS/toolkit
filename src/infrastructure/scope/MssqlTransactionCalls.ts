import type { Knex } from 'knex'
import type { Readable } from 'stream'

import { ABORT_ANSWER_MS, ITediousConnection } from '../bulk-insert/shared/mssqlBulkLoad'

import type { KnexTransactionLevel } from './KnexTransactionLevel'
import { callAfterEnd, callBesideStream } from './refusals'

const BUSY_CHECK_MS = 5

interface IMssqlConnection extends ITediousConnection {
  readonly inTransaction: boolean
  cancel(): boolean
  close(): void
}

interface IMssqlTransactionClient {
  requestQueue: unknown[]
  _query(connection: unknown, query: unknown): Promise<unknown>
  _stream(connection: unknown, query: unknown, stream: Readable): Promise<unknown>
  acquireConnection(): Promise<IMssqlConnection>
  transaction(container: (nested: Knex.Transaction) => unknown, ...rest: unknown[]): INestedTransaction
}

interface INestedTransaction {
  savepoint(connection: unknown): Promise<void>
}

interface ICallOptions {
  readonly stream?: Readable
  readonly isStream?: boolean
}

interface ICall {
  readonly level: KnexTransactionLevel
  readonly stream?: Readable
  readonly send: () => Promise<void>
  readonly refuse: (reason: Error) => void
}

export class MssqlTransactionCalls {
  readonly #connection: IMssqlConnection
  readonly #levels = new WeakMap<IMssqlTransactionClient, KnexTransactionLevel>()
  #waiting: ICall[] = []
  #running?: ICall
  #isSending = false
  #heldBy?: KnexTransactionLevel

  private constructor(connection: IMssqlConnection) {
    this.#connection = connection
  }

  public static async of(transaction: Knex.Transaction): Promise<MssqlTransactionCalls> {
    const client = transaction.client as IMssqlTransactionClient
    return new MssqlTransactionCalls(await client.acquireConnection())
  }

  public takeOver(transaction: Knex.Transaction, level: KnexTransactionLevel): void {
    const client = transaction.client as IMssqlTransactionClient
    if (!this.#levels.has(client)) {
      this.#replaceQueueOf(client)
    }
    this.#levels.set(client, level)
  }

  public refusal(): Error | undefined {
    if (this.#connection.state?.name === 'Final') {
      return new Error('The connection of this transaction is closed, so this call was not sent')
    }
    if (!this.#connection.inTransaction) {
      return new Error('SQL Server has ended this transaction, so this call was not sent')
    }
    return undefined
  }

  public inTurn<T>(level: KnexTransactionLevel, send: () => Promise<T>, { stream, isStream }: ICallOptions = {}): Promise<T> {
    return new Promise((resolve, reject) => {
      const call: ICall = {
        level,
        stream,
        send: () => send().then(resolve, reject),
        refuse: (reason) => {
          stream?.destroy(reason)
          reject(reason)
        },
      }
      if (level.hasEnded) {
        call.refuse(callAfterEnd())
        return
      }
      if (level.isReadingStream && !isStream) {
        call.refuse(callBesideStream())
        return
      }
      this.#waiting.push(call)
      void this.#sendWaiting()
    })
  }

  public async finish(level: KnexTransactionLevel): Promise<void> {
    const isOwn = (call: ICall): boolean => call.level.isWithin(level)
    this.#endStreams(isOwn)
    this.#refuseWaiting((call) => isOwn(call) && call.stream !== undefined)
    await this.#settled(
      level,
      () => this.#waiting.some(isOwn) || this.#isConnectionBusy(),
      () => this.#running?.stream !== undefined && isOwn(this.#running)
    )
  }

  public async stop(level: KnexTransactionLevel): Promise<void> {
    if (level.hasLeftConnection) {
      return
    }
    const isOwn = (call: ICall): boolean => call.level.isWithin(level)
    this.#heldBy = level
    this.#endStreams(isOwn)
    this.#refuseWaiting(isOwn)
    await nextTurn()
    await this.#settled(
      level,
      () => this.#isConnectionBusy(),
      () => true
    )
  }

  public goOn(level: KnexTransactionLevel): void {
    if (this.#heldBy === level) {
      this.#heldBy = undefined
      void this.#sendWaiting()
    }
  }

  #replaceQueueOf(client: IMssqlTransactionClient): void {
    assertKnownClient(client)
    const sendQuery = client._query.bind(client) as IMssqlTransactionClient['_query']
    const sendStream = client._stream.bind(client) as IMssqlTransactionClient['_stream']
    const acquireConnection = client.acquireConnection.bind(client) as IMssqlTransactionClient['acquireConnection']
    const openNested = client.transaction.bind(client) as IMssqlTransactionClient['transaction']
    const level = (): KnexTransactionLevel => this.#levels.get(client) as KnexTransactionLevel

    client.requestQueue = []
    client._query = (connection, query) => this.inTurn(level(), () => sendQuery(connection, query))
    client._stream = (connection, query, stream) => this.inTurn(level(), () => sendStream(connection, query, stream), { stream })
    client.acquireConnection = () => (level().hasEnded ? Promise.reject(callAfterEnd()) : acquireConnection())
    client.transaction = (container, ...rest) => {
      const takingOver = (transaction: Knex.Transaction): unknown => {
        this.takeOver(transaction, level())
        return container(transaction)
      }
      const nested = openNested(takingOver, ...rest)
      const savepoint = nested.savepoint.bind(nested) as INestedTransaction['savepoint']
      nested.savepoint = (connection) => this.inTurn(level(), () => savepoint(connection))
      return nested
    }
  }

  async #sendWaiting(): Promise<void> {
    if (this.#isSending) {
      return
    }
    this.#isSending = true
    while (this.#waiting.length > 0 && !this.#heldBy) {
      if (this.#isConnectionBusy()) {
        await sleep(BUSY_CHECK_MS)
      } else {
        await this.#send(this.#waiting.shift() as ICall)
        await this.#letCallerEndTransaction()
      }
    }
    this.#isSending = false
  }

  async #letCallerEndTransaction(): Promise<void> {
    if (this.#waiting.length > 0) {
      await nextTurn()
    }
  }

  async #send(call: ICall): Promise<void> {
    const refusal = this.refusal()
    if (refusal) {
      call.refuse(refusal)
      return
    }
    this.#running = call
    await call.send()
    this.#running = undefined
  }

  #endStreams(isOwn: (call: ICall) => boolean): void {
    const calls = this.#running ? [this.#running, ...this.#waiting] : this.#waiting
    for (const { stream } of calls.filter(isOwn)) {
      stream?.on('error', ignoreError)
      stream?.destroy(new Error('The transaction ended before this stream was read to its end'))
    }
  }

  #refuseWaiting(isRefused: (call: ICall) => boolean): void {
    const refused = this.#waiting.filter(isRefused)
    this.#waiting = this.#waiting.filter((call) => !isRefused(call))
    refused.forEach((call) => call.refuse(callAfterEnd()))
  }

  async #settled(level: KnexTransactionLevel, isPending: () => boolean, mustStop: () => boolean): Promise<void> {
    const closeAt = performance.now() + ABORT_ANSWER_MS
    while (!level.hasLeftConnection && isPending()) {
      if (mustStop()) {
        this.#stopRunning(closeAt)
      }
      await sleep(BUSY_CHECK_MS)
    }
  }

  #stopRunning(closeAt: number): void {
    if (performance.now() < closeAt) {
      this.#connection.cancel()
    } else {
      this.#connection.close()
    }
  }

  #isConnectionBusy(): boolean {
    const state = this.#connection.state?.name
    return state !== 'LoggedIn' && state !== 'Final'
  }
}

export function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function assertKnownClient({ _query, _stream }: Partial<IMssqlTransactionClient>): void {
  if (typeof _query !== 'function' || typeof _stream !== 'function') {
    throw new Error(
      'KnexConnectionScope does not support this version of knex: its SQL Server client has no _query() or _stream(), ' +
        'so the calls of a transaction cannot be kept on its connection'
    )
  }
}

function ignoreError(): void {
  return undefined
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}
