import { ConditionBuilder } from '@cleverjs/condition-builder'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { MikroTransactionLevel } from '../../src/infrastructure/scope/MikroTransactionLevel'

import { closeLibrary, ILibrary, inRequest, IWriter, openLibrary, seed } from './support/library'

describe('MikroConnectionScope: the end of a transaction', () => {
  let library: ILibrary

  beforeAll(async () => {
    library = await openLibrary()
  })

  afterAll(async () => {
    await closeLibrary(library)
  })

  beforeEach(async () => {
    await seed(library.orm)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('a failure while closing the level does not replace the error that rolled the transaction back', async () => {
    const { orm, scope, novels } = library
    vi.spyOn(MikroTransactionLevel.prototype, 'close').mockImplementation(() => {
      throw new Error('close failed')
    })

    const failed = inRequest(orm, () =>
      scope.transaction(async () => {
        await novels.findById(1)
        throw new Error('original failure')
      })
    )

    await expect(failed).rejects.toThrow('original failure')
  })

  it('only calls that loaded entities hand their fork to the transaction level', async () => {
    const { orm, scope, novels, writers } = library
    const adopt = vi.spyOn(MikroTransactionLevel.prototype, 'adopt')

    await inRequest(orm, () =>
      scope.transaction(async () => {
        await novels.count()
        await novels.update(ConditionBuilder.create({ id: 1 }).build(), { title: 'renamed' })
        await novels.deleteById(4)
        await writers.insertMany([{ email: 'many@x', name: 'many' } as Omit<IWriter, 'id'>])
        expect(adopt).not.toHaveBeenCalled()
        await novels.findById(1)
        expect(adopt).toHaveBeenCalledTimes(1)
      })
    )
  })
})
