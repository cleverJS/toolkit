import { ref, UniqueConstraintViolationException } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IMapper, MikroFieldMapper } from '../../src'
import { MikroRepository } from '../../src/mikro'

import { closeLibrary, ILibrary, inRequest, NovelEntity, novelTitles, openLibrary, query, seed, writerWithNovelsLoaded } from './support/library'
import { AuthorRenamingMapper, IBook, NovelDraft, NovelDraftMapper } from './support/mappers'
import { CommentEntity, commentLinks, commentRepository, mediaEntities, seedMedia, videoHeldThroughComment } from './support/media'

describe('MikroRepository: a held object in a relation value is found by what it is, whatever the mapper', () => {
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

  function repositoryWith<Domain>(mapper: IMapper<Domain, NovelEntity>): MikroRepository<NovelEntity, Domain> {
    return new MikroRepository<NovelEntity, Domain>(library.scope, mapper, {
      entityClass: NovelEntity,
      conditionRegistry: library.conditionRegistry,
    })
  }

  describe('a held video in a polymorphic relation, next to a post with the same id', () => {
    beforeEach(async () => {
      await seedMedia(library.orm)
    })

    it('insert writes a link to that video', async () => {
      const comments = commentRepository(library)

      await inRequest(library.orm, async () => {
        const video = await videoHeldThroughComment(comments)
        await comments.insert({ body: 'reply', commentable: video } as unknown as CommentEntity)
      })

      expect(await commentLinks(library.orm)).toEqual(['1:uow_posts/1', '2:uow_videos/1', '3:uow_videos/1'])
    })

    it('updateById writes a link to that video', async () => {
      const comments = commentRepository(library)

      await inRequest(library.orm, async () => {
        const video = await videoHeldThroughComment(comments)
        await comments.updateById(1, { commentable: video })
      })

      expect(await commentLinks(library.orm)).toEqual(['1:uow_videos/1', '2:uow_videos/1'])
    })

    it('insertMany writes a link to that video', async () => {
      const comments = commentRepository(library)

      await inRequest(library.orm, async () => {
        const video = await videoHeldThroughComment(comments)
        await comments.insertMany([{ body: 'many', commentable: video } as unknown as CommentEntity])
      })

      expect(await commentLinks(library.orm)).toEqual(['1:uow_posts/1', '2:uow_videos/1', '3:uow_videos/1'])
    })
  })

  it('a custom mapper that renames the relation key and exposes no field mapping: a failed insert is not committed later', async () => {
    const { orm } = library
    const books = repositoryWith<IBook>(new AuthorRenamingMapper())

    const held = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(books.insert({ title: 't2.1', author: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await books.insert({ title: 'next', author: ref(writer) })
      return writer.novels.getItems().map((novel) => novel.title)
    })

    expect(held).toEqual(['t1.1', 't1.2'])
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '4:t2.2', '6:next'])
  })

  it('insertMany through that mapper: a failed batch leaves nothing in the held writer and is not committed later', async () => {
    const { orm } = library
    const books = repositoryWith<IBook>(new AuthorRenamingMapper())

    const held = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(
        books.insertMany([
          { title: 'many', author: ref(writer) },
          { title: 't2.1', author: ref(writer) },
        ])
      ).rejects.toThrow(UniqueConstraintViolationException)
      const after = writer.novels.getItems().map((novel) => novel.title)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await books.insert({ title: 'next', author: ref(writer) })
      return after
    })

    expect(held).toEqual(['t1.1', 't1.2'])
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '4:t2.2', '7:next'])
  })

  it('MikroFieldMapper renaming author to writer: a failed insert is not committed later (regression guard)', async () => {
    const { orm } = library
    const books = repositoryWith<IBook>(new MikroFieldMapper<IBook, NovelEntity>(NovelEntity, { author: 'writer' }))

    const held = await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await expect(books.insert({ title: 't2.1', author: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await books.insert({ title: 'next', author: ref(writer) })
      return writer.novels.getItems().map((novel) => novel.title)
    })

    expect(held).toEqual(['t1.1', 't1.2'])
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '4:t2.2', '6:next'])
  })

  it('a domain class instance keeps its prototype, so a mapper can read its getter while a held relation is replaced', async () => {
    const { orm } = library
    const drafts = repositoryWith<NovelDraft>(new NovelDraftMapper())

    await inRequest(orm, async () => {
      const writer = await writerWithNovelsLoaded(library, 1)
      await drafts.insert(new NovelDraft('draft', ref(writer)))
    })

    expect(await query(orm, "select title, writer_id from uow_novels where title = 'DRAFT'")).toEqual([{ title: 'DRAFT', writer_id: 1 }])
  })
})
