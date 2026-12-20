import { ref, UniqueConstraintViolationException } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  closeLibrary,
  ILibrary,
  inRequest,
  novelTitles,
  openLibrary,
  outcome,
  query,
  seed,
  WriterEntity,
  writerWithNovelsLoaded,
} from './support/library'

describe('MikroRepository: a failed write does not reach a later call through an object the caller holds', () => {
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

  it('P1 an insert that failed with a held writer as its relation is not committed by a later insert with that writer', async () => {
    const { orm, novels } = library

    const held = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(novels.insert({ title: 't2.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await novels.insert({ title: 'next', writer: ref(writer) })
      return writer.novels.getItems().map((novel) => novel.title)
    })

    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '4:t2.2', '6:next'])
    expect(held).toEqual(['t1.1', 't1.2'])
  })

  it('P2 while the conflict stays, a later valid insert with the same held writer is saved', async () => {
    const { orm, novels } = library

    const next = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(novels.insert({ title: 't2.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      return outcome(() => novels.insert({ title: 'next', writer: ref(writer) }))
    })

    expect(next).toBe('ok')
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1', '4:t2.2', '6:next'])
  })

  it('P4 an insert that failed with a held writer is not committed by a later updateById that moves a novel to that writer', async () => {
    const { orm, novels } = library

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(novels.insert({ title: 't2.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await novels.updateById(4, { writer: ref(writer) })
    })

    expect(await query(orm, 'select id, title, writer_id from uow_novels order by id')).toEqual([
      { id: 1, title: 't1.1', writer_id: 1 },
      { id: 2, title: 't1.2', writer_id: 1 },
      { id: 4, title: 't2.2', writer_id: 1 },
    ])
  })

  it('P10 an updateById that failed while moving a novel to a held writer is not committed by a later insert with that writer', async () => {
    const { orm, novels } = library

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(novels.updateById(3, { title: 't1.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "update uow_novels set title = 'moved' where title = 't1.1'")
      await novels.insert({ title: 'next', writer: ref(writer) })
    })

    expect(await query(orm, 'select title, writer_id from uow_novels where id = 3')).toEqual([{ title: 't2.1', writer_id: 2 }])
  })

  it('P11 inside a transaction, an insert that failed in a nested transaction does not fail a later insert with the held writer', async () => {
    const { orm, scope, novels } = library
    const insertIn = (writer: WriterEntity, title: string) => novels.insert({ title, writer: ref(writer) })
    const withHeldWriter = async (): Promise<void> => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await outcome(() => scope.transaction(() => insertIn(writer, 't2.1')))
      await insertIn(writer, 'next')
    }

    const outer = await inRequest(orm, () => outcome(() => scope.transaction(withHeldWriter)))

    expect(outer).toBe('ok')
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1', '4:t2.2', '6:next'])
  })
})
