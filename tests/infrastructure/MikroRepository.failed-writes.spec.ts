import { ForeignKeyConstraintViolationException, ref, UniqueConstraintViolationException } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  closeLibrary,
  found,
  ILibrary,
  inRequest,
  IWriter,
  loaded,
  novelTitles,
  openLibrary,
  outcome,
  query,
  seed,
  writerEmails,
  WriterEntity,
} from './support/library'

describe('MikroRepository: a failed write does not reach a later call of the same request', () => {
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

  it('F1 after an update that broke a unique key, the next insert is saved and a re-read shows the stored value', async () => {
    const { orm, writers } = library

    const reread = await inRequest(orm, async () => {
      await writers.findById(2)
      await expect(writers.updateById(2, { email: 'w1@x' })).rejects.toThrow(UniqueConstraintViolationException)
      await writers.insert({ email: 'w9@x', name: 'nine' } as Omit<IWriter, 'id'>)
      return found(writers.findById(2))
    })

    expect(reread.email).toBe('w2@x')
    expect(await writerEmails(orm)).toEqual(['1:w1@x', '2:w2@x', '3:w9@x'])
  })

  it('F2 in a loop that catches per item, a failed update fails neither the next item nor a later insert, and writes no NULL', async () => {
    const { orm, novels } = library
    const updates: [number, string][] = [
      [3, 'x3'],
      [2, 't1.1'],
      [4, 'x4'],
    ]

    const results = await inRequest(orm, async () => {
      await novels.findAll()
      const settled: string[] = []
      for (const [id, title] of updates) {
        settled.push(await outcome(() => novels.updateById(id, { title })))
      }
      await query(orm, 'delete from uow_novels where id = 1')
      settled.push(await outcome(() => novels.insert({ title: 'later', writer: ref(WriterEntity, 1) })))
      return settled
    })

    expect(results).toEqual(['ok', 'failed', 'ok', 'ok'])
    expect(await novelTitles(orm)).toEqual(['2:t1.2', '3:x3', '4:x4', '5:later'])
  })

  it('F3 a failed insert whose relation came from an earlier read leaves that relation loadable', async () => {
    const { orm, novels, writers } = library

    const state = await inRequest(orm, async () => {
      const first = await found(novels.findById(1))
      await expect(novels.insert({ title: 't1.2', writer: first.writer })).rejects.toThrow(UniqueConstraintViolationException)
      await novels.insert({ title: 'ok one', writer: ref(WriterEntity, 2) })
      const writer = await found(writers.findById(1))
      await writer.novels.init()
      return { novels: writer.novels.count(), name: (await loaded(first.writer)).name }
    })

    expect(state).toEqual({ novels: 2, name: 'writer1' })
  })

  it('F4 inside a transaction, a failed nested transaction per item fails neither the next item nor the outer commit', async () => {
    const { orm, scope, novels } = library
    const updates: [number, string][] = [
      [3, 'x3'],
      [2, 't1.1'],
      [4, 'x4'],
    ]

    const results = await inRequest(orm, () =>
      scope.transaction(async () => {
        await novels.findAll()
        const settled: string[] = []
        for (const [id, title] of updates) {
          settled.push(await outcome(() => scope.transaction(() => novels.updateById(id, { title }))))
        }
        return settled
      })
    )

    expect(results).toEqual(['ok', 'failed', 'ok'])
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:x3', '4:x4'])
  })

  it('F5 a failed insert whose relation is a loaded collection owner reaches neither the next insert nor a re-read', async () => {
    const { orm, novels, writers } = library

    const reread = await inRequest(orm, async () => {
      const writer = await found(writers.findById(1))
      await writer.novels.init()
      await expect(novels.insert({ title: 't2.1', writer: ref(writer.novels.owner) })).rejects.toThrow(UniqueConstraintViolationException)
      await novels.insert({ title: 'ok two', writer: ref(WriterEntity, 2) })
      const again = await found(writers.findById(1))
      await again.novels.init()
      return again.novels.count()
    })

    expect(reread).toBe(2)
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1', '4:t2.2', '6:ok two'])
  })

  it('F6 after such a failed insert, once the conflict is gone, a later transaction does not commit the failed row', async () => {
    const { orm, scope, novels, writers } = library

    await inRequest(orm, async () => {
      const writer = await found(writers.findById(1))
      await writer.novels.init()
      await expect(novels.insert({ title: 't2.1', writer: ref(writer.novels.owner) })).rejects.toThrow(UniqueConstraintViolationException)
      await query(orm, "delete from uow_novels where title = 't2.1'")
      await scope.transaction(() => novels.insert({ title: 'in tx', writer: ref(WriterEntity, 2) }))
    })

    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '4:t2.2', '6:in tx'])
  })

  it('F7 an object the caller holds keeps its value after its update failed, and a later insert can use it', async () => {
    const { orm, novels, writers } = library

    const held = await inRequest(orm, async () => {
      const third = await found(novels.findById(3))
      const writer = await loaded(third.writer)
      await expect(writers.updateById(2, { email: 'w1@x' })).rejects.toThrow(UniqueConstraintViolationException)
      const email = writer.email
      await novels.insert({ title: 'F7', writer: ref(writer) })
      return email
    })

    expect(held).toBe('w2@x')
    expect(await novelTitles(orm)).toContain('5:F7')
  })

  it('a delete refused by a foreign key leaves nothing behind: a later insert and delete go through', async () => {
    const { orm, novels, writers } = library

    await inRequest(orm, async () => {
      await writers.findById(1)
      await expect(writers.deleteById(1)).rejects.toThrow(ForeignKeyConstraintViolationException)
      await writers.insert({ email: 'w3@x', name: 'three' } as Omit<IWriter, 'id'>)
      expect(await novels.deleteById(4)).toBe(1)
    })

    expect(await writerEmails(orm)).toEqual(['1:w1@x', '2:w2@x', '3:w3@x'])
    expect(await novelTitles(orm)).toEqual(['1:t1.1', '2:t1.2', '3:t2.1'])
  })

  it('a failed insert breaks neither a later delete nor a later read', async () => {
    const { orm, novels } = library

    const counted = await inRequest(orm, async () => {
      await expect(novels.insert({ title: 't1.1', writer: ref(WriterEntity, 1) })).rejects.toThrow(UniqueConstraintViolationException)
      expect(await novels.deleteById(4)).toBe(1)
      return novels.count()
    })

    expect(counted).toBe(3)
  })
})
