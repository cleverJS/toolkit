import Module from 'node:module'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { rejectionOf } from '../support/calls'
import { IEveryType, openEveryType, sourceOf } from '../support/everyType'

interface IResolver {
  _resolveFilename: (request: string, parent: { filename?: string }, ...rest: unknown[]) => string
}

describe('bulkInsert() on PostgreSQL where the toolkit does not find a package for COPY', () => {
  const resolver = Module as unknown as IResolver
  const resolve = resolver._resolveFilename
  const seen = { missing: 'pg-copy-streams' }
  let library: IEveryType

  beforeAll(async () => {
    resolver._resolveFilename = function (this: unknown, request, parent, ...rest) {
      if (request === seen.missing && parent.filename?.includes('/src/infrastructure/')) {
        throw Object.assign(new Error(`Cannot find module '${request}'`), { code: 'MODULE_NOT_FOUND' })
      }
      return Reflect.apply(resolve, this, [request, parent, ...rest])
    }
    library = await openEveryType()
  })

  beforeEach(async () => {
    await library.empty()
  })

  afterAll(async () => {
    resolver._resolveFilename = resolve
    vi.restoreAllMocks()
    await library.close()
  })

  it('KnexRepository fails with the message that names the package, as before', async () => {
    const error = await rejectionOf(library.knex().bulkInsert(sourceOf([{ txt: 'a' }])))

    expect(error.message).toContain("requires the optional peer dependency 'pg-copy-streams'")
    expect(await library.knex().count()).toBe(0)
  })

  it('MikroRepository inserts in batches, in and outside a transaction, and warns once in the process', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)

    expect(await library.mikro().bulkInsert(sourceOf([{ txt: 'a' }]))).toBe(1)
    expect(await library.scope.transaction(() => library.mikro().bulkInsert(sourceOf([{ txt: 'b' }])))).toBe(1)
    seen.missing = 'pg'
    expect(await library.mikro().bulkInsert(sourceOf([{ txt: 'c' }]))).toBe(1)

    expect(await library.db('et_rows').pluck('txt').orderBy('id')).toEqual(['a', 'b', 'c'])
    expect(library.sent.filter((sql) => /^copy/i.test(sql))).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('pnpm add pg pg-copy-streams')
  })
})
