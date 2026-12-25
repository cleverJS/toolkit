import { ConditionBuilder } from '@cleverjs/condition-builder'
import { ChangeSetType, EventArgs, EventSubscriber, FlushEventArgs, ref, UniqueConstraintViolationException } from '@mikro-orm/core'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  AuditEntity,
  closeLibrary,
  found,
  ILibrary,
  inRequest,
  must,
  NovelEntity,
  novelTitles,
  openLibrary,
  query,
  seed,
  WriterEntity,
} from './support/library'

const NEEDS_WRITER_NAME = 'needs writer name'

class NovelAuditSubscriber implements EventSubscriber<NovelEntity> {
  public getSubscribedEntities(): [typeof NovelEntity] {
    return [NovelEntity]
  }

  public async beforeCreate(args: EventArgs<NovelEntity>): Promise<void> {
    if (args.entity.title !== NEEDS_WRITER_NAME) {
      return
    }
    const writer = await args.em.findOne(WriterEntity, { id: args.entity.writer.id })
    args.entity.title = `by ${writer?.name}`
  }

  public onFlush(args: FlushEventArgs): void {
    for (const changeSet of args.uow.getChangeSets()) {
      if (changeSet.type === ChangeSetType.CREATE && changeSet.entity instanceof NovelEntity && changeSet.entity.title === NEEDS_WRITER_NAME) {
        const audit = args.em.create(AuditEntity, { action: `novel ${changeSet.entity.title}` }, { partial: true })
        args.uow.computeChangeSet(audit)
      }
    }
  }
}

describe('MikroRepository: patterns whose behaviour 4.0 changes or keeps, wired as nest-core wires it', () => {
  let library: ILibrary

  beforeAll(async () => {
    library = await openLibrary()
    library.orm.em.getEventManager().registerSubscriber(new NovelAuditSubscriber())
  })

  afterAll(async () => {
    await closeLibrary(library)
  })

  beforeEach(async () => {
    await seed(library.orm)
  })

  async function partialWriter(id: number): Promise<WriterEntity> {
    const [writer] = await library.writers.findPartial<WriterEntity>({
      condition: ConditionBuilder.create({ id }).build(),
      select: ['id', 'email'],
    })
    return must(writer)
  }

  async function writerName(id: number): Promise<string | null> {
    const [row] = await query<{ name: string | null }>(library.orm, `select name from uow_writers where id = ${id}`)
    return must(row).name
  }

  describe('changed in 4.0', () => {
    it('R3 the same related row reached from two reads is two objects', async () => {
      const { orm, novels } = library

      const [first, second] = await inRequest(orm, async () => [await found(novels.findById(1)), await found(novels.findById(2))])

      expect(first.writer.id).toBe(second.writer.id)
      expect(first.writer.unwrap()).not.toBe(second.writer.unwrap())
    })

    it('R7 a change made through the EntityManager directly is not saved by a later repository write', async () => {
      const { orm, scope, novels } = library

      await inRequest(orm, async () => {
        const em = scope.getConnection()
        const writer = must(await em.findOne(WriterEntity, { id: 1 }))
        writer.name = 'changed via EM'
        em.create(WriterEntity, { email: 'created@x', name: 'via em.create' }, { partial: true })
        await novels.insert({ title: 'R7', writer: ref(WriterEntity, 2) })
      })

      expect(await writerName(1)).toBe('writer1')
      expect(await query(orm, "select id from uow_writers where email = 'created@x'")).toEqual([])
    })

    it('R10 a findPartial result changed in memory is not saved by a later unrelated write', async () => {
      const { orm, novels } = library

      await inRequest(orm, async () => {
        const writer = await partialWriter(2)
        writer.email = 'mutated@x'
        await novels.insert({ title: 'R10', writer: ref(WriterEntity, 1) })
      })

      expect(await query(orm, 'select email from uow_writers where id = 2')).toEqual([{ email: 'w2@x' }])
    })

    it('outside any request (a job), a repository read and write work and leave nothing in the global EntityManager', async () => {
      const { orm, novels } = library

      const created = await novels.insert({ title: 'job', writer: ref(WriterEntity, 1) })
      const reread = await found(novels.findById(created.id))

      expect(reread.title).toBe('job')
      expect(orm.em.getUnitOfWork(false).getIdentityMap().values()).toHaveLength(0)
    })

    it('R11 an EntityManager-loaded writer in a failed insert: once the conflict is gone, a later transaction does not commit the failed row', async () => {
      const { orm, scope, novels } = library

      await inRequest(orm, async () => {
        const writer = must(await scope.getConnection().findOne(WriterEntity, { id: 1 }))
        await writer.novels.init()
        await expect(novels.insert({ title: 't2.1', writer: ref(writer) })).rejects.toThrow(UniqueConstraintViolationException)
        await query(orm, "delete from uow_novels where title = 't2.1'")
        await scope.transaction(() => novels.insert({ title: 'in tx', writer: ref(WriterEntity, 2) }))
      })

      expect(await query(orm, "select count(*)::int as n from uow_novels where title = 't2.1'")).toEqual([{ n: 0 }])
    })
  })

  describe('kept in 4.0', () => {
    it('R1 a findPartial writer as the relation of an insert writes the novel and nothing on the writer', async () => {
      const { orm, novels } = library

      await inRequest(orm, async () => {
        const writer = await partialWriter(1)
        await novels.insert({ title: 'R1', writer: ref(writer) })
      })

      expect(await novelTitles(orm)).toContain('5:R1')
      expect(await writerName(1)).toBe('writer1')
    })

    it("R2 another call's Ref works as the relation of insert and updateById", async () => {
      const { orm, novels } = library

      await inRequest(orm, async () => {
        const first = await found(novels.findById(1))
        await novels.insert({ title: 'R2', writer: first.writer })
        await novels.updateById(3, { writer: first.writer })
      })

      expect(await query(orm, "select writer_id from uow_novels where id = 3 or title = 'R2' order by id")).toEqual([
        { writer_id: 1 },
        { writer_id: 1 },
      ])
    })

    it('R4 a subscriber reads through args.em in beforeCreate and adds a row in onFlush, inside and outside a transaction', async () => {
      const { orm, scope, novels } = library

      await inRequest(orm, async () => {
        await novels.insert({ title: NEEDS_WRITER_NAME, writer: ref(WriterEntity, 2) })
        await scope.transaction(() => novels.insert({ title: NEEDS_WRITER_NAME, writer: ref(WriterEntity, 1) }))
      })

      expect(await query(orm, "select title from uow_novels where title like 'by %' order by id")).toEqual([
        { title: 'by writer2' },
        { title: 'by writer1' },
      ])
      expect(await query(orm, 'select action from uow_audits order by id')).toEqual([
        { action: `novel ${NEEDS_WRITER_NAME}` },
        { action: `novel ${NEEDS_WRITER_NAME}` },
      ])
    })

    it('R6 onCreate and onUpdate property hooks fill their columns', async () => {
      const { orm, novels } = library

      await inRequest(orm, async () => {
        const created = await novels.insert({ title: 'R6', writer: ref(WriterEntity, 1) })
        await novels.updateById(created.id, { title: 'R6b' })
      })

      expect(
        await query(orm, "select created_at is not null as created, updated_at is not null as updated from uow_novels where title = 'R6b'")
      ).toEqual([{ created: true, updated: true }])
    })

    it('R8 an entity loaded through the EntityManager before scope.transaction() and changed inside it is saved', async () => {
      const { orm, scope } = library

      await inRequest(orm, async () => {
        const writer = must(await scope.getConnection().findOne(WriterEntity, { id: 1 }))
        await scope.transaction(async () => {
          writer.name = 'changed in tx'
          await Promise.resolve()
        })
      })

      expect(await writerName(1)).toBe('changed in tx')
    })
  })
})
