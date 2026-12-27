import { inspect } from 'node:util'
import { PassThrough } from 'stream'
import { TYPES } from 'tedious'
import { afterEach, beforeEach, describe, expect, it, Mock, vi } from 'vitest'

import { IRunBulkLoadArgs, ITediousBulkLoad, ITediousConnection, runBulkLoad } from '../../../src/infrastructure/bulk-insert/shared/mssqlBulkLoad'
import { firstRowOf } from '../support/calls'

type TAnswer = Parameters<ITediousConnection['newBulkLoad']>[2]
type TSource = IRunBulkLoadArgs<{ code: string }>['stream']
type TColumn = IRunBulkLoadArgs<{ code: string }>['fields'][number]['column']
type TWriters = Record<'generateParameterData' | 'writeValue', () => Iterable<unknown>>

class SilentConnection implements ITediousConnection {
  public readonly close = vi.fn()
  public readonly execBulkLoad = vi.fn()
  public readonly addColumn = vi.fn<ITediousBulkLoad['addColumn']>()
  public answer: TAnswer = () => undefined

  public newBulkLoad(_table: string, _options: unknown, callback: TAnswer): ReturnType<ITediousConnection['newBulkLoad']> {
    this.answer = callback
    return { setTimeout: () => undefined, addColumn: this.addColumn }
  }
}

describe('runBulkLoad() after a failure', () => {
  let connection: SilentConnection
  let source: TSource
  let failure: Error

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    connection = new SilentConnection()
    source = new PassThrough({ objectMode: true }) as TSource
    failure = new Error('input failed')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function load(timeout?: number, column: Partial<TColumn> = {}): { settled: Mock<(result: unknown) => void> } {
    const settled = vi.fn<(result: unknown) => void>()
    const code = { name: 'code', type: TYPES.NVarChar, options: { length: 10, nullable: false }, isIdentity: false, isComputed: false, ...column }
    runBulkLoad<{ code: string }>({
      connection,
      table: 'items',
      stream: source,
      fields: [{ key: 'code', column: code, mayHaveDefault: false, isLeftOut: false }],
      timeout,
    }).then(settled, settled)
    return { settled }
  }

  async function inputFails(): Promise<void> {
    source.write({ code: 'b1' })
    source.destroy(failure)
    await vi.advanceTimersByTimeAsync(1)
  }

  it('the input is destroyed at once, the call rejects with the first error only when the connection has answered', async () => {
    const { settled } = load()

    await inputFails()

    expect(source.destroyed).toBe(true)
    expect(settled).not.toHaveBeenCalled()

    connection.answer(new Error('later error'))
    await vi.advanceTimersByTimeAsync(60_000)

    expect(settled.mock.calls).toEqual([[failure]])
    expect(settled.mock.calls[0][0]).toBe(failure)
    expect(connection.close).not.toHaveBeenCalled()
  })

  it('an answer without an error does not turn a failed load into a successful one', async () => {
    const { settled } = load()

    await inputFails()
    connection.answer(null, 1)
    await vi.advanceTimersByTimeAsync(0)

    expect(settled.mock.calls[0][0]).toBe(failure)
  })

  it.each([
    { timeout: undefined, limit: 15_000 },
    { timeout: 0, limit: 15_000 },
    { timeout: 60_000, limit: 60_000 },
  ])('a connection that never answers is closed after $limit ms with timeout $timeout, and the call rejects with the first error', async (wait) => {
    const { settled } = load(wait.timeout)

    await inputFails()
    await vi.advanceTimersByTimeAsync(wait.limit - 2)

    expect(settled).not.toHaveBeenCalled()
    expect(connection.close).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(2)

    expect(connection.close).toHaveBeenCalledOnce()
    expect(settled.mock.calls[0][0]).toBe(failure)
  })

  describe('the driver stops reading the rows', () => {
    beforeEach(() => {
      connection.execBulkLoad.mockImplementation((_bulkLoad, rows: AsyncIterable<unknown>) => {
        void firstRowOf(rows)
      })
    })

    it('the call rejects with the error the connection answers with, and destroys the input at once', async () => {
      const { settled } = load()

      source.write({ code: 'b1' })
      await vi.advanceTimersByTimeAsync(1)

      expect(source.destroyed).toBe(true)
      expect(settled).not.toHaveBeenCalled()

      connection.answer(failure)
      await vi.advanceTimersByTimeAsync(0)

      expect(settled.mock.calls[0][0]).toBe(failure)
    })

    it('a connection that never answers is closed, and the call rejects with the error the close brings', async () => {
      connection.close.mockImplementation(() => connection.answer(failure))
      const { settled } = load()

      source.write({ code: 'b1' })
      await vi.advanceTimersByTimeAsync(15_001)

      expect(connection.close).toHaveBeenCalledOnce()
      expect(settled.mock.calls[0][0]).toBe(failure)
    })

    it('an answer without an error does not turn the stopped load into a successful one', async () => {
      const { settled } = load()

      source.write({ code: 'b1' })
      await vi.advanceTimersByTimeAsync(1)
      connection.answer(null, 1)
      await vi.advanceTimersByTimeAsync(0)

      expect(settled.mock.calls[0][0]).toMatchObject({ code: 'ABORT_ERR' })
    })
  })

  it('an input that fails with an AbortError of its own rejects the call with that error, also when the connection is closed', async () => {
    failure = Object.assign(new Error('download cancelled'), { name: 'AbortError', code: 'ABORT_ERR' })
    connection.close.mockImplementation(() => connection.answer(new Error('Connection closed before request completed.')))
    const { settled } = load()

    await inputFails()
    await vi.advanceTimersByTimeAsync(15_000)

    expect(connection.close).toHaveBeenCalledOnce()
    expect(settled.mock.calls[0][0]).toBe(failure)
  })

  it.each<[string, keyof TWriters, (type: TWriters) => unknown, (error: Error) => Error]>([
    ['tedious up to 20.0', 'generateParameterData', (type) => [...type.generateParameterData()], (error) => error],
    [
      'tedious 20.3 and later',
      'writeValue',
      (type) => type.writeValue(),
      (error) => new TypeError("Column 'code' could not be serialized at row index 0", { cause: error }),
    ],
  ])('%s refuses a number in %s(): the error names the column and hides the number', async (_driver, method, write, answerWith) => {
    const refuse = (): never => {
      throw new RangeError('Value 1234567890.12 is out of range for DECIMAL(9, 2).')
    }
    connection.execBulkLoad.mockImplementation(() => {
      try {
        write(connection.addColumn.mock.calls[0][1] as TWriters)
      } catch (error) {
        connection.answer(answerWith(error as Error))
      }
    })
    const type = { ...TYPES.Decimal, [method]: refuse }

    const { settled } = load(undefined, { type, options: { precision: 9, scale: 2, nullable: false } })
    await vi.advanceTimersByTimeAsync(0)

    const error = settled.mock.calls[0][0] as Error
    expect(error.message).toBe('Column "code": Invalid number.')
    expect(inspect(error, { depth: Infinity })).not.toContain('1234567890')
  })

  it('an error thrown by execBulkLoad() rejects the call at once: no answer will come', async () => {
    connection.execBulkLoad.mockImplementation(() => {
      throw failure
    })

    const { settled } = load()
    await vi.advanceTimersByTimeAsync(0)

    expect(settled.mock.calls[0][0]).toBe(failure)
    expect(source.destroyed).toBe(true)
  })

  it('an error the connection reports rejects the call at once and destroys the input', async () => {
    const { settled } = load()

    connection.answer(failure)
    await vi.advanceTimersByTimeAsync(0)

    expect(settled.mock.calls[0][0]).toBe(failure)
    expect(source.destroyed).toBe(true)
  })
})
