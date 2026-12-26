import { Collection, EntityManager, Ref, wrap } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { collectGarbage } from './support/calls'
import { closeLibrary, found, ILibrary, loaded, NovelEntity, openLibrary, seed, WriterEntity } from './support/library'

const READS = 150

type TLoad = () => Promise<string | number | null>

describe('MikroRepository: what a running transaction keeps of its earlier calls', { timeout: 30_000 }, () => {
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

  async function readAndForget(): Promise<WeakRef<EntityManager>> {
    const { writer } = await found(library.novels.findById(1))
    return new WeakRef(wrap(writer.unwrap(), true).__em as EntityManager)
  }

  async function readsAndForgets(): Promise<WeakRef<EntityManager>[]> {
    const read: WeakRef<EntityManager>[] = []
    for (let n = 0; n < READS; n++) {
      read.push(await readAndForget())
    }
    return read
  }

  function aliveOf(references: WeakRef<WeakKey>[]): number {
    return references.filter((reference) => reference.deref() !== undefined).length
  }

  it.each<[string, () => Promise<WeakRef<EntityManager>[]>]>([
    ['of this transaction', () => readsAndForgets()],
    ['of a nested transaction that has ended', () => library.scope.transaction(readsAndForgets)],
  ])('a read %s, whose result the caller has dropped, can be collected while the transaction runs', async (_which, reads) => {
    const alive = await library.scope.transaction(async () => {
      const read = await reads()
      await collectGarbage()
      return aliveOf(read)
    })

    expect(alive).toBe(0)
  })

  const helds: [string, () => Promise<TLoad>, string | number][] = [
    [
      'an entity',
      async () => {
        const [novel] = await library.novels.findPartial<NovelEntity>({ select: ['id'], sort: { id: 'asc' } })
        return async () => (await wrap(novel).init())?.title ?? null
      },
      't1.1',
    ],
    [
      'a collection',
      async () => {
        const { novels }: { novels: Collection<NovelEntity, WriterEntity> } = await found(library.writers.findById(1))
        return async () => (await novels.init()).count()
      },
      2,
    ],
    [
      'a reference',
      async () => {
        const { writer }: { writer: Ref<WriterEntity> } = await found(library.novels.findById(1))
        return async () => (await loaded(writer)).name
      },
      'writer1',
    ],
  ]

  async function rolledBack(work: () => Promise<TLoad>): Promise<TLoad> {
    const held: { load?: TLoad } = {}
    const transaction = library.scope.transaction(async () => {
      held.load = await work()
      throw new Error('roll back')
    })
    await expect(transaction).rejects.toThrow('roll back')
    return held.load as TLoad
  }

  describe.each(helds)('the caller holds only %s, and everything else is collected', (_kind, hold, answer) => {
    async function holdWhileOthersAreCollected(): Promise<TLoad> {
      const load = await hold()
      const others = await readsAndForgets()
      await collectGarbage()
      expect(aliveOf(others)).toBe(0)
      return load
    }

    it.each<[string, (work: () => Promise<TLoad>) => Promise<TLoad>]>([
      ['the commit', (work) => library.scope.transaction(work)],
      ['the commit of the outer transaction', (work) => library.scope.transaction(() => library.scope.transaction(work))],
      ['a rollback', rolledBack],
    ])('lazy loading works after %s', async (_end, transact) => {
      const load = await transact(holdWhileOthersAreCollected)
      await collectGarbage()

      expect(await load()).toBe(answer)
    })
  })
})
