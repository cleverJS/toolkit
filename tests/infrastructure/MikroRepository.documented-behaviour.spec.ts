import { ConditionBuilder } from '@cleverjs/condition-builder'
import { ForeignKeyConstraintViolationException, ref, UniqueConstraintViolationException, wrap } from '@mikro-orm/core'
import { PassThrough } from 'stream'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IMapper } from '../../src'
import { MikroRepository } from '../../src/mikro'

import {
  closeLibrary,
  ILibrary,
  INovel,
  inRequest,
  NovelEntity,
  novelTitles,
  openLibrary,
  query,
  seed,
  writerEmails,
  WriterEntity,
  writerWithNovelsLoaded,
} from './support/library'
import { SealedDraft, SealedDraftMapper, WriterNameInTitleMapper } from './support/mappers'
import { commentLinks, commentRepository, mediaEntities, seedMedia, videoHeldThroughComment } from './support/media'

describe('MikroRepository: behaviour 4.0 documents for the migration notes', () => {
  let library: ILibrary

  beforeAll(async () => {
    library = await openLibrary(mediaEntities)
  })

  afterAll(async () => {
    await closeLibrary(library)
  })

  beforeEach(async () => {
    await seed(library.orm)
  })

  function streamOf(rows: Omit<INovel, 'id'>[]): PassThrough & AsyncIterable<INovel> {
    const stream = new PassThrough({ objectMode: true })
    for (const row of rows) {
      stream.write(row)
    }
    stream.end()
    return stream as PassThrough & AsyncIterable<INovel>
  }

  function repositoryWith<Domain>(mapper: IMapper<Domain, NovelEntity>): MikroRepository<NovelEntity, Domain> {
    return new MikroRepository<NovelEntity, Domain>(library.scope, mapper, {
      entityClass: NovelEntity,
      conditionRegistry: library.conditionRegistry,
    })
  }

  it('kept in 4.0: a new writer passed as the relation of a failed insert keeps the id and managed state that call gave it, so a retry with it fails on the foreign key', async () => {
    const { orm, novels } = library

    const after = await inRequest(orm, async () => {
      const writer = Object.assign(new WriterEntity(), { email: 'new@x', name: 'new' })
      await expect(novels.insert({ title: 't2.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      const state = { hasId: typeof writer.id === 'number', managed: wrap(writer, true).isManaged() }
      await expect(novels.insert({ title: 'retry', writer: ref(writer) })).rejects.toThrow(ForeignKeyConstraintViolationException)
      return state
    })

    expect(after).toEqual({ hasId: true, managed: true })
    expect(await writerEmails(orm)).toEqual(['1:w1@x', '2:w2@x'])
  })

  it("kept in 4.0: a failed bulkInsert with a held writer leaves its rows in that writer's loaded collection; a later insert with the writer does not save them", async () => {
    const { orm, novels } = library

    const held = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(novels.bulkInsert(streamOf([{ title: 'bulk', writer: ref(writer) }]))).rejects.toThrow('invalid input syntax for type integer')
      const after = writer.novels.getItems().map((novel) => novel.title)
      await novels.insert({ title: 'next', writer: ref(writer) })
      return after
    })

    expect(held).toEqual(['t1.1', 't1.2', 'bulk'])
    const titles = (await novelTitles(orm)).map((title) => title.split(':')[1])
    expect(titles).toEqual(['t1.1', 't1.2', 't2.1', 't2.2', 'next'])
  })

  it('changed in 4.0: a change the caller made to a held writer is not saved by a write that links to it', async () => {
    const { orm, novels } = library

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      writer.name = 'changed by caller'
      await novels.insert({ title: 'linked', writer: ref(writer) })
    })

    expect(await query(orm, 'select name from uow_writers where id = 1')).toEqual([{ name: 'writer1' }])
  })

  it("changed in 4.0: a mapper that reads a related writer's field in toEntity gets the call's reference and reads undefined", async () => {
    const { orm } = library
    const signed = repositoryWith(new WriterNameInTitleMapper())

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await signed.insert({ title: 'read', writer: ref(writer) })
    })

    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1', '4:t2.2', '5:undefined/read'])
  })

  it('changed in 4.0: a domain class with a #private field fails with TypeError when it carries a relation value, also ref(WriterEntity, 1)', async () => {
    const { orm } = library
    const drafts = repositoryWith(new SealedDraftMapper())

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(drafts.insert(new SealedDraft('held', ref(writer)))).rejects.toThrow('Cannot read private member')
      await expect(drafts.insert(new SealedDraft('by key', ref(WriterEntity, 1)))).rejects.toThrow('Cannot read private member')
    })

    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1', '4:t2.2'])
  })

  it('kept from 3.1.1: update() by condition with an entity in a polymorphic relation writes its id into the type column', async () => {
    const { orm } = library
    const comments = commentRepository(library)
    await seedMedia(orm)

    await inRequest(orm, async () => {
      const video = await videoHeldThroughComment(comments)
      await comments.update(ConditionBuilder.create({ id: 1 }).build(), { commentable: video })
    })

    expect(await commentLinks(orm)).toEqual(['1:1/1', '2:uow_videos/1'])
  })
})
