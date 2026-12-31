import { AdapterType, ConditionAdapterRegistry, KyselyConditionAdapter, MikroOrmConditionAdapter } from '@cleverjs/condition-builder'
import { BaseEntity, Collection, EntitySchema, Ref, RequestContext } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'

import { MikroIdentityMapper } from '../../../src'
import { MikroConnectionScope, MikroRepository } from '../../../src/mikro'

export class WriterEntity extends BaseEntity {
  declare public id: number
  declare public email: string
  declare public name: string | null
  declare public novels: Collection<NovelEntity, WriterEntity>
}

export class NovelEntity extends BaseEntity {
  declare public id: number
  declare public title: string | null
  declare public writer: Ref<WriterEntity>
  declare public createdAt?: Date | null
  declare public updatedAt?: Date | null
}

export class AuditEntity extends BaseEntity {
  declare public id: number
  declare public action: string
}

export const WriterSchema = new EntitySchema<WriterEntity>({
  class: WriterEntity,
  tableName: 'uow_writers',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    email: { type: 'string', unique: true },
    name: { type: 'string', nullable: true },
    novels: { kind: '1:m', entity: () => NovelEntity, mappedBy: 'writer' },
  },
})

export const NovelSchema = new EntitySchema<NovelEntity>({
  class: NovelEntity,
  tableName: 'uow_novels',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    title: { type: 'string', unique: true, nullable: true },
    writer: { kind: 'm:1', entity: () => WriterEntity, ref: true },
    createdAt: { type: 'Date', nullable: true, onCreate: () => new Date() },
    updatedAt: { type: 'Date', nullable: true, onUpdate: () => new Date() },
  },
})

export const AuditSchema = new EntitySchema<AuditEntity>({
  class: AuditEntity,
  tableName: 'uow_audits',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: true },
    action: { type: 'string' },
  },
})

export interface IWriter {
  id: number
  email: string
  name: string | null
  novels: Collection<NovelEntity, WriterEntity>
}

export interface INovel {
  id: number
  title: string | null
  writer: Ref<WriterEntity>
  createdAt?: Date | null
  updatedAt?: Date | null
}

async function initOrm(extraEntities: EntitySchema[] = []) {
  return MikroORM.init({
    entities: [WriterSchema, NovelSchema, AuditSchema, ...extraEntities],
    dbName: process.env.POSTGRES_DB || 'test_db',
    host: process.env.POSTGRES_HOST || 'localhost',
    port: parseInt(process.env.POSTGRES_PORT || '5433'),
    user: process.env.POSTGRES_USER || 'test_db',
    password: process.env.POSTGRES_PASSWORD || 'test_db',
    debug: false,
  })
}

export type TOrm = Awaited<ReturnType<typeof initOrm>>

export interface ILibrary {
  orm: TOrm
  conditionRegistry: ConditionAdapterRegistry
  scope: MikroConnectionScope
  writers: MikroRepository<WriterEntity, IWriter, 'id'>
  novels: MikroRepository<NovelEntity, INovel, 'id'>
}

export async function openLibrary(extraEntities: EntitySchema[] = []): Promise<ILibrary> {
  const orm = await initOrm(extraEntities)
  await orm.schema.drop()
  await orm.schema.create()

  const conditionRegistry = new ConditionAdapterRegistry()
  conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: 'postgres' }))
  conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter({ dialect: 'postgres' }))

  const scope = new MikroConnectionScope(orm.em)
  const writers = new MikroRepository<WriterEntity, IWriter, 'id'>(scope, new MikroIdentityMapper<IWriter, WriterEntity>(WriterEntity), {
    entityClass: WriterEntity,
    conditionRegistry,
  })
  const novels = new MikroRepository<NovelEntity, INovel, 'id'>(scope, new MikroIdentityMapper<INovel, NovelEntity>(NovelEntity), {
    entityClass: NovelEntity,
    conditionRegistry,
  })

  return { orm, conditionRegistry, scope, writers, novels }
}

export async function closeLibrary(library: ILibrary): Promise<void> {
  await library.orm.schema.drop()
  await library.orm.close(true)
}

export async function seed(orm: TOrm, writers = 2, novelsPerWriter = 2): Promise<void> {
  await query(orm, 'truncate uow_audits, uow_novels, uow_writers restart identity cascade')
  const writerRows = Array.from({ length: writers }, (_, i) => `('w${i + 1}@x', 'writer${i + 1}')`)
  await query(orm, `insert into uow_writers (email, name) values ${writerRows.join(', ')}`)
  const novelRows: string[] = []
  for (let w = 1; w <= writers; w++) {
    for (let n = 1; n <= novelsPerWriter; n++) {
      novelRows.push(`('t${w}.${n}', ${w})`)
    }
  }
  if (novelRows.length) {
    await query(orm, `insert into uow_novels (title, writer_id) values ${novelRows.join(', ')}`)
  }
}

export async function query<T = Record<string, unknown>>(orm: TOrm, sql: string): Promise<T[]> {
  return (await orm.em.getConnection().execute<T>(sql)) as T[]
}

export async function novelTitles(orm: TOrm): Promise<string[]> {
  const rows = await query<{ id: number; title: string | null }>(orm, 'select id, title from uow_novels order by id')
  return rows.map((r) => `${r.id}:${r.title}`)
}

export async function writerEmails(orm: TOrm): Promise<string[]> {
  const rows = await query<{ id: number; email: string }>(orm, 'select id, email from uow_writers order by id')
  return rows.map((r) => `${r.id}:${r.email}`)
}

export async function inRequest<T>(orm: TOrm, fn: () => Promise<T>): Promise<T> {
  return RequestContext.create(orm.em, fn)
}

export function requestEntityCount(): number {
  const em = RequestContext.getEntityManager()
  return em ? em.getUnitOfWork(false).getIdentityMap().values().length : -1
}

export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('expected a value')
  }
  return value
}

export async function found<T>(pending: Promise<T | null>): Promise<T> {
  return must(await pending)
}

export async function writerWithNovelsLoaded(library: ILibrary, id: number): Promise<WriterEntity> {
  const writer = await found(library.writers.findById(id))
  await writer.novels.init()
  return writer.novels.owner
}

export async function loaded<T extends object>(reference: Ref<T>): Promise<T> {
  return must((await reference.load()) as T | null)
}

export async function outcome(fn: () => Promise<unknown>): Promise<'ok' | 'failed'> {
  try {
    await fn()
    return 'ok'
  } catch {
    return 'failed'
  }
}
