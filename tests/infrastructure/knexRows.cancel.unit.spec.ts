import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

import { TransactionLevel } from '../../src/infrastructure/scope/TransactionLevel'
import { knexRows } from '../../src/infrastructure/stream/knexRows'
import { TReadBatches } from '../../src/infrastructure/stream/RowStream'

class Level extends TransactionLevel {
  public inTurn(send: () => Promise<void>): Promise<void> {
    return send()
  }
}

class FakeRequest extends EventEmitter {
  public constructor(
    _sql: string,
    public readonly complete: (error?: Error) => void
  ) {
    super()
  }

  public pause(): void {}

  public resume(): void {}
}

describe('a stream of Knex on SQL Server in a transaction, stopped after its first row', () => {
  it.each([
    ['the server confirms the cancel: the transaction goes on', Object.assign(new Error('Canceled.'), { code: 'ECANCEL' }), false],
    [
      'the query fails before the cancel reaches the server: the transaction is rollback-only',
      Object.assign(new Error('Conversion failed'), { code: 'EREQUEST', number: 245 }),
      true,
    ],
  ])('%s', async (_name, answer, hasFailed) => {
    const sent: FakeRequest[] = []
    const connection = { inTransaction: true, execSql: (request: FakeRequest) => sent.push(request), cancel: () => sent[0].complete(answer) }
    const client = {
      dialect: 'mssql',
      driver: { Request: FakeRequest },
      acquireConnection: () => Promise.resolve(connection),
      releaseConnection: () => Promise.resolve(),
      emit: () => true,
      _assignBindings: () => undefined,
      processResponse: ({ response }: { response: unknown[] }) => response,
      postProcessResponse: (rows: unknown[]) => rows,
    }
    const builder = { toSQL: () => ({ method: 'select', toNative: () => ({ sql: 'select 1', bindings: [] }) }), queryContext: () => undefined }
    const level = new Level()
    const rows = TransactionLevel.openStream(level, knexRows({ client, isTransaction: true } as never, builder, level) as TReadBatches, (row) => row)
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    sent[0].emit('row', [1])
    await rows.opened()

    rows.destroy()
    await rows.released

    expect(level.hasFailed).toBe(hasFailed)
  })
})
