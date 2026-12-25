import { ConditionBuilder } from '@cleverjs/condition-builder'
import { ref, wrap } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { MikroIdentityMapper } from '../../src'
import { MikroRepository } from '../../src/mikro'

import { DelegatingConnectionScope } from './support/DelegatingConnectionScope'
import {
  closeLibrary,
  found,
  ILibrary,
  INovel,
  inRequest,
  loaded,
  must,
  NovelEntity,
  openLibrary,
  outcome,
  requestEntityCount,
  seed,
  WriterEntity,
} from './support/library'

describe('MikroRepository: lazy loading on what a call returned', () => {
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

  async function partialNovel(id: number): Promise<NovelEntity> {
    const [novel] = await library.novels.findPartial<NovelEntity>({
      condition: ConditionBuilder.create({ id }).build(),
      select: ['id', 'title', 'writer'],
    })
    return must(novel)
  }

  describe('outside a transaction', () => {
    it('L1 Reference.load() on a read novel', async () => {
      const { orm, novels } = library

      const name = await inRequest(orm, async () => {
        const novel = await found(novels.findById(1))
        return (await loaded(novel.writer)).name
      })

      expect(name).toBe('writer1')
    })

    it('L2 Collection.init() on a read writer', async () => {
      const { orm, writers } = library

      const count = await inRequest(orm, async () => {
        const writer = await found(writers.findById(1))
        await writer.novels.init()
        return writer.novels.count()
      })

      expect(count).toBe(2)
    })

    it('L6 Reference.load() and wrap(e).init() on a findPartial result', async () => {
      const { orm } = library

      const state = await inRequest(orm, async () => {
        const novel = await partialNovel(1)
        const name = (await loaded(novel.writer)).name
        await wrap(novel).init()
        return { name, createdAtLoaded: novel.createdAt !== undefined }
      })

      expect(state).toEqual({ name: 'writer1', createdAtLoaded: true })
    })

    it('L10 two reads give different objects for the same related row (changed in 4.0)', async () => {
      const { orm, novels, writers } = library

      const { novel, writer } = await inRequest(orm, async () => {
        const read = { novel: await found(novels.findById(1)), writer: await found(writers.findById(1)) }
        await read.writer.novels.init()
        return read
      })

      expect(writer.novels.count()).toBe(2)
      expect(novel.writer.unwrap()).not.toBe(writer.novels.owner)
    })
  })

  describe('after a transaction ends', () => {
    it('L3 Reference.load() after commit on a novel read inside', async () => {
      const { orm, scope, novels } = library

      const name = await inRequest(orm, async () => {
        const novel = await scope.transaction(() => found(novels.findById(1)))
        return (await loaded(novel.writer)).name
      })

      expect(name).toBe('writer1')
    })

    it('L4 Collection.init() after commit on a writer read inside', async () => {
      const { orm, scope, writers } = library

      const count = await inRequest(orm, async () => {
        const writer = await scope.transaction(() => found(writers.findById(1)))
        await writer.novels.init()
        return writer.novels.count()
      })

      expect(count).toBe(2)
    })

    it('L5 Reference.load() inside the transaction', async () => {
      const { orm, scope, novels } = library

      const name = await inRequest(orm, () =>
        scope.transaction(async () => {
          const novel = await found(novels.findById(1))
          return (await loaded(novel.writer)).name
        })
      )

      expect(name).toBe('writer1')
    })

    it('L7 wrap(e).init() after commit on a findPartial result read inside', async () => {
      const { orm, scope } = library

      const title = await inRequest(orm, async () => {
        const novel = await scope.transaction(() => partialNovel(1))
        await wrap(novel).init()
        return novel.title
      })

      expect(title).toBe('t1.1')
    })

    it('L8 Reference.load() after commit on a novel inserted inside', async () => {
      const { orm, scope, novels } = library

      const name = await inRequest(orm, async () => {
        const created = await scope.transaction(() => novels.insert({ title: 'new in tx', writer: ref(WriterEntity, 2) }))
        return (await loaded(created.writer)).name
      })

      expect(name).toBe('writer2')
    })

    it('L9 Reference.load() after commit when the request had read the related writer before the transaction', async () => {
      const { orm, scope, novels, writers } = library

      const name = await inRequest(orm, async () => {
        await writers.findById(1)
        const novel = await scope.transaction(() => found(novels.findById(1)))
        return (await loaded(novel.writer)).name
      })

      expect(name).toBe('writer1')
    })

    it('L11 a nested transaction ended successfully: Reference.load() inside the outer one', async () => {
      const { orm, scope, novels } = library

      const name = await inRequest(orm, () =>
        scope.transaction(async () => {
          const novel = await scope.transaction(() => found(novels.findById(1)))
          return (await loaded(novel.writer)).name
        })
      )

      expect(name).toBe('writer1')
    })

    it('L12 a nested transaction failed and was caught: Reference.load() inside the outer one', async () => {
      const { orm, scope, novels } = library
      const held: { novel?: INovel } = {}

      const name = await inRequest(orm, () =>
        scope.transaction(async () => {
          await outcome(() =>
            scope.transaction(async () => {
              held.novel = await found(novels.findById(1))
              throw new Error('nested fails')
            })
          )
          return (await loaded(must(held.novel).writer)).name
        })
      )

      expect(name).toBe('writer1')
    })

    it('L13 a novel read in a nested transaction: Reference.load() after the outer commit', async () => {
      const { orm, scope, novels } = library

      const name = await inRequest(orm, async () => {
        const novel = await scope.transaction(() => scope.transaction(() => found(novels.findById(1))))
        return (await loaded(novel.writer)).name
      })

      expect(name).toBe('writer1')
    })

    it('L14 a rolled-back transaction: the caller holds the uncommitted value, and Reference.load() works', async () => {
      const { orm, scope, novels } = library
      const held: { novel?: INovel } = {}

      const name = await inRequest(orm, async () => {
        await expect(
          scope.transaction(async () => {
            held.novel = await novels.updateById(1, { title: 'rolled back title' })
            throw new Error('roll back')
          })
        ).rejects.toThrow('roll back')
        return (await loaded(must(held.novel).writer)).name
      })

      expect(must(held.novel).title).toBe('rolled back title')
      expect(name).toBe('writer1')
    })
  })

  describe('through other wiring', () => {
    it('L3 in a job outside any request: Reference.load() after commit', async () => {
      const { scope, novels } = library

      const novel = await scope.transaction(() => found(novels.findById(1)))

      expect((await loaded(novel.writer)).name).toBe('writer1')
    })

    it('L3 through a scope that delegates its transactions to MikroConnectionScope, as identity does', async () => {
      const { orm, conditionRegistry } = library
      const delegating = new DelegatingConnectionScope(orm.em)
      const repository = new MikroRepository<NovelEntity, INovel, 'id'>(delegating, new MikroIdentityMapper<INovel, NovelEntity>(NovelEntity), {
        entityClass: NovelEntity,
        conditionRegistry,
      })

      const name = await inRequest(orm, async () => {
        const novel = await delegating.transaction(() => found(repository.findById(1)))
        return (await loaded(novel.writer)).name
      })

      expect(name).toBe('writer1')
    })
  })

  describe('what a transaction leaves in the request', () => {
    it('after a commit, the request EntityManager holds no entities', async () => {
      const { orm, scope, novels } = library

      const held = await inRequest(orm, async () => {
        await scope.transaction(async () => {
          await novels.findAll()
          await novels.insert({ title: 'in tx', writer: ref(WriterEntity, 1) })
        })
        return requestEntityCount()
      })

      expect(held).toBe(0)
    })

    it('a second transaction does not share objects with the first', async () => {
      const { orm, scope, novels } = library

      const [first, second] = await inRequest(orm, async () => [
        await scope.transaction(() => found(novels.findById(1))),
        await scope.transaction(() => found(novels.findById(2))),
      ])

      expect(first.writer.id).toBe(second.writer.id)
      expect(first.writer.unwrap()).not.toBe(second.writer.unwrap())
    })
  })

  describe('nested and parallel work', () => {
    async function writerNames(read: INovel[]): Promise<(string | null)[]> {
      return Promise.all(read.map(async (novel) => (await loaded(novel.writer)).name))
    }

    it('P5 a read in the outer transaction after a nested one ended: Reference.load() after commit (regression guard)', async () => {
      const { orm, scope, novels } = library

      const state = await inRequest(orm, async () => {
        const novel = await scope.transaction(async () => {
          await scope.transaction(() => novels.findById(3))
          return found(novels.findById(1))
        })
        return { names: await writerNames([novel]), held: requestEntityCount() }
      })

      expect(state).toEqual({ names: ['writer1'], held: 0 })
    })

    it('P6 reads and an insert run with Promise.all inside one transaction: Reference.load() after commit (regression guard)', async () => {
      const { orm, scope, novels } = library

      const state = await inRequest(orm, async () => {
        const read = await scope.transaction(() =>
          Promise.all([found(novels.findById(1)), found(novels.findById(3)), novels.insert({ title: 'parallel', writer: ref(WriterEntity, 2) })])
        )
        return { names: await writerNames(read), held: requestEntityCount() }
      })

      expect(state).toEqual({ names: ['writer1', 'writer2', 'writer2'], held: 0 })
    })

    it('P7 two transactions run in parallel in one request: Reference.load() after both commit (regression guard)', async () => {
      const { orm, scope, novels } = library

      const state = await inRequest(orm, async () => {
        const read = await Promise.all([scope.transaction(() => found(novels.findById(1))), scope.transaction(() => found(novels.findById(3)))])
        return { names: await writerNames(read), held: requestEntityCount() }
      })

      expect(state).toEqual({ names: ['writer1', 'writer2'], held: 0 })
    })
  })
})
