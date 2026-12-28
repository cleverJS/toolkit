import { TYPES } from 'tedious'
import { describe, expect, it, vi } from 'vitest'

import { IMikroBulkInsertContext, ITediousConnection, MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { itemsStream, rejectionOf } from '../support/calls'

const inspector = {
  inspect: () => Promise.resolve([{ name: 'code', type: TYPES.NVarChar, options: {}, isIdentity: false, isComputed: false }]),
}

function oneRow(row: object = { code: 'a' }): IMikroBulkInsertContext {
  return {
    kysely: {},
    table: 'items',
    stream: itemsStream([row]),
    objectToDBmapping: { code: 'code' },
    isInTransaction: false,
  } as unknown as IMikroBulkInsertContext
}

describe('MssqlBulkLoadBulkInsertStrategy with a connection it cannot use', () => {
  it.each([
    [
      'a connection that is not logged in',
      { newBulkLoad: vi.fn(), execBulkLoad: vi.fn(), state: { name: 'Final' } },
      'MssqlBulkLoadBulkInsertStrategy: tedious connection is not in LoggedIn state (actual: Final).',
    ],
    [
      'an object that is no tedious connection',
      {},
      'MssqlBulkLoadBulkInsertStrategy: factory.acquire() did not return a tedious-compatible connection.',
    ],
  ])('%s is released once with the error the caller gets', async (_name, unusable, message) => {
    const connection = unusable as unknown as ITediousConnection
    const release = vi.fn()
    const strategy = new MssqlBulkLoadBulkInsertStrategy({ factory: { acquire: () => Promise.resolve(connection), release }, inspector })

    const error = await rejectionOf(strategy.execute(oneRow()))

    expect(error.message).toBe(message)
    expect(release).toHaveBeenCalledTimes(1)
    expect(release.mock.calls[0][0]).toBe(connection)
    expect(release.mock.calls[0][1]).toBe(error)
  })

  it('the caller gets the error of the check, also when release() fails', async () => {
    const release = vi.fn(() => Promise.reject(new Error('release failed')))
    const acquire = () => Promise.resolve({} as unknown as ITediousConnection)
    const strategy = new MssqlBulkLoadBulkInsertStrategy({ factory: { acquire, release }, inspector })

    const error = await rejectionOf(strategy.execute(oneRow()))

    expect(error.message).toContain('did not return a tedious-compatible connection')
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('a first row without a value is refused before a connection is taken', async () => {
    const acquire = vi.fn()
    const strategy = new MssqlBulkLoadBulkInsertStrategy({ factory: { acquire, release: vi.fn() }, inspector })

    const error = await rejectionOf(strategy.execute(oneRow({ code: undefined })))

    expect(error.message).toContain('The first row of bulkInsert() has undefined in every field')
    expect(acquire).not.toHaveBeenCalled()
  })
})
