import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, IMapper } from '../../../src'
import { IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'
import { drain } from '../support/calls'
import { sourceOf, TRow } from '../support/everyType'
import { connectionConfig } from '../support/knexLedger'
import { registry } from '../support/streamTargets'

class PlainEntity extends BaseEntity {}
class AnySchemaEntity extends BaseEntity {}
class OwnSchemaEntity extends BaseEntity {}

const SCHEMAS = ['public', 'st_config', 'st_tenant', 'st_own']
const properties = { id: { type: 'integer', primary: true, autoincrement: true }, txt: { type: 'text', nullable: true } }
const entities = [
  new EntitySchema<any>({ class: PlainEntity, tableName: 'st_items', properties }),
  new EntitySchema<any>({ class: AnySchemaEntity, tableName: 'st_items', schema: '*', properties }),
  new EntitySchema<any>({ class: OwnSchemaEntity, tableName: 'st_items', schema: 'st_own', properties }),
]

describe('the schema of the table that a MikroRepository writes to', () => {
  let db: Knex
  let orm: MikroORM

  beforeAll(async () => {
    db = knex(connectionConfig('postgresql'))
    for (const schema of SCHEMAS) {
      await db.raw(`create schema if not exists ${schema}`)
      await db.raw(`drop table if exists ${schema}.st_items`)
      await db.raw(`create table ${schema}.st_items (id serial primary key, txt text)`)
    }
    const { host, port, user, password, database: dbName } = connectionConfig('postgresql').connection as Record<string, string>
    orm = await PostgreSqlMikroORM.init({
      entities,
      host,
      port: Number(port),
      user,
      password,
      dbName,
      schema: 'st_config',
      allowGlobalContext: true,
      logger: () => undefined,
    })
  })

  beforeEach(async () => {
    for (const schema of SCHEMAS) {
      await db(`${schema}.st_items`).truncate()
    }
  })

  afterAll(async () => {
    await orm.close(true)
    await db.raw('drop schema st_config, st_tenant, st_own cascade; drop table public.st_items')
    await db.destroy()
  })

  async function savedBySchema(): Promise<Record<string, unknown[]>> {
    const saved: Record<string, unknown[]> = {}
    for (const schema of SCHEMAS) {
      const texts = (await db(`${schema}.st_items`).pluck('txt').orderBy('id')) as unknown[]
      if (texts.length > 0) {
        saved[schema] = texts
      }
    }
    return saved
  }

  it.each([
    ['the entity names one', OwnSchemaEntity, 'st_tenant', 'st_own'],
    ['only the EntityManager names one', PlainEntity, 'st_tenant', 'st_tenant'],
    ['the entity takes any, the EntityManager names one', AnySchemaEntity, 'st_tenant', 'st_tenant'],
    ['only the configuration names one', PlainEntity, undefined, 'st_config'],
  ])('%s: insert(), COPY, batches and stream() use the same table', async (_name, entityClass, schema, expected) => {
    const scope = new MikroConnectionScope(orm.em.fork({ schema }))
    const repository = (bulkInsertStrategy?: IMikroBulkInsertStrategy): MikroRepository<BaseEntity, TRow, 'id'> =>
      new MikroRepository<BaseEntity, TRow, 'id'>(scope, new IdentityMapper<TRow>() as unknown as IMapper<TRow, BaseEntity>, {
        entityClass,
        conditionRegistry: registry('postgresql'),
        bulkInsertStrategy,
      })

    await repository().insert({ txt: 'insert' })
    await repository().bulkInsert(sourceOf([{ txt: 'copy' }]))
    await repository(new KyselyChunkedBulkInsertStrategy()).bulkInsert(sourceOf([{ txt: 'batches' }]))

    expect(await savedBySchema()).toEqual({ [expected]: ['insert', 'copy', 'batches'] })
    expect(await drain(repository().stream({ select: ['txt'], sort: { id: 'asc' } }))).toEqual([
      { txt: 'insert' },
      { txt: 'copy' },
      { txt: 'batches' },
    ])
  })
})
