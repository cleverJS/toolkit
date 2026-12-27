import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, IMapper } from '../../../src'
import {
  allowBulkLoad,
  IMikroBulkInsertStrategy,
  KyselyChunkedBulkInsertStrategy,
  MikroConnectionScope,
  MikroRepository,
  MssqlBulkLoadBulkInsertStrategy,
  PostgresCopyBulkInsertStrategy,
} from '../../../src/mikro'
import { rejectionOf } from '../support/calls'
import { sourceOf, TRow } from '../support/everyType'
import { connectionConfig, TDatabase } from '../support/knexLedger'
import { databases, registry, TAnyKysely } from '../support/streamTargets'

class NoteEntity extends BaseEntity {}

const OTHER_DATABASE = 'ak_other'
const TEST_MS = 30_000
const entities = [
  new EntitySchema<any>({
    class: NoteEntity,
    tableName: 'ak_notes',
    properties: { id: { type: 'integer', primary: true, autoincrement: true }, txt: { type: 'string', nullable: true } },
  }),
]
const createSql: Record<TDatabase, string> = {
  postgresql: 'drop table if exists ak_notes; create table ak_notes (id serial primary key, txt text)',
  mssql: 'drop table if exists ak_notes; create table ak_notes (id int identity primary key, txt varchar(20))',
}

type TWay = [name: string, strategy: IMikroBulkInsertStrategy]
const batches: TWay = ['the batches', new KyselyChunkedBulkInsertStrategy(2)]
const ways: Record<TDatabase, TWay[]> = {
  postgresql: [batches, ['COPY', new PostgresCopyBulkInsertStrategy()]],
  mssql: [batches, ['BulkLoad', new MssqlBulkLoadBulkInsertStrategy()]],
}

async function openOrm(database: TDatabase, dbName: string): Promise<MikroORM> {
  const { host, port, user, password } = connectionConfig(database).connection as Record<string, string>
  const common = { entities, host, port: Number(port), user, password, dbName, allowGlobalContext: true, logger: () => undefined }
  return database === 'postgresql'
    ? PostgreSqlMikroORM.init(common)
    : MsSqlMikroORM.init({ ...common, driverOptions: { options: { trustServerCertificate: true } }, onCreateConnection: allowBulkLoad })
}

function openKnex(database: TDatabase, name: string): Knex {
  const config = connectionConfig(database)
  return knex({ ...config, connection: { ...(config.connection as object), database: name } })
}

describe.each(databases)('a strategy of your own that gives the toolkit another Kysely, on %s', (database) => {
  const ownDatabase = (connectionConfig(database).connection as { database: string }).database
  let db: Knex
  let otherDb: Knex
  let orm: MikroORM
  let otherOrm: MikroORM

  beforeAll(async () => {
    db = openKnex(database, ownDatabase)
    await db.raw(`drop database if exists ${OTHER_DATABASE}`)
    await db.raw(`create database ${OTHER_DATABASE}`)
    otherDb = openKnex(database, OTHER_DATABASE)
    await db.raw(createSql[database])
    await otherDb.raw(createSql[database])
    orm = await openOrm(database, ownDatabase)
    otherOrm = await openOrm(database, OTHER_DATABASE)
  }, TEST_MS)

  beforeEach(async () => {
    await db('ak_notes').delete()
    await otherDb('ak_notes').delete()
  })

  afterAll(async () => {
    await orm.close(true)
    await otherOrm.close(true)
    await otherDb.destroy()
    await db.raw('drop table ak_notes')
    await db.raw(database === 'mssql' ? `alter database ${OTHER_DATABASE} set single_user with rollback immediate` : 'select 1')
    await db.raw(`drop database ${OTHER_DATABASE}`)
    await db.destroy()
  }, TEST_MS)

  const otherKysely = (): TAnyKysely => (otherOrm.em as unknown as { getKysely(): TAnyKysely }).getKysely()
  const rows = (): ReturnType<typeof sourceOf> => sourceOf([{ txt: 'a' }, { txt: 'b' }, { txt: 'c' }])

  function repository(bulkInsertStrategy: IMikroBulkInsertStrategy): MikroRepository<BaseEntity, TRow, 'id'> {
    const mapper = new IdentityMapper<TRow>() as unknown as IMapper<TRow, BaseEntity>
    const config = { entityClass: NoteEntity, conditionRegistry: registry(), bulkInsertStrategy }
    return new MikroRepository<BaseEntity, TRow, 'id'>(new MikroConnectionScope(orm.em), mapper, config)
  }

  function inTransactionOfItsOwn(next: IMikroBulkInsertStrategy, failure?: Error): IMikroBulkInsertStrategy {
    return {
      execute: (context) =>
        context.kysely.transaction().execute(async (transaction) => {
          const count = await next.execute({ ...context, kysely: transaction })
          if (failure) {
            throw failure
          }
          return count
        }),
    }
  }

  it.each(ways[database])('a transaction of its own, %s: its rollback takes the rows back, its commit saves them', async (_name, next) => {
    const failure = new Error('the strategy rolls back')

    expect(await rejectionOf(repository(inTransactionOfItsOwn(next, failure)).bulkInsert(rows()))).toBe(failure)
    expect(await db('ak_notes').pluck('txt')).toEqual([])

    expect(await repository(inTransactionOfItsOwn(next)).bulkInsert(rows())).toBe(3)
    expect(await db('ak_notes').pluck('txt').orderBy('id')).toEqual(['a', 'b', 'c'])
  })

  it.each(ways[database])('the Kysely of another database, %s: the rows are there and not here', async (_name, next) => {
    const own: IMikroBulkInsertStrategy = { execute: (context) => next.execute({ ...context, kysely: otherKysely() }) }

    expect(await repository(own).bulkInsert(rows())).toBe(3)

    expect(await otherDb('ak_notes').pluck('txt').orderBy('id')).toEqual(['a', 'b', 'c'])
    expect(await db('ak_notes').pluck('txt')).toEqual([])
  })
})
