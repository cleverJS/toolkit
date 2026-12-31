import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import knex, { Knex } from 'knex'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, IMapper, IRepository } from '../../../src'
import {
  IMssqlBulkInsertStrategyOptions,
  IMssqlSchemaInspector,
  KnexConnectionScope,
  KnexRepository,
  MssqlBulkInsertStrategy,
  MssqlSchemaInspector,
} from '../../../src/knex'
import { MikroConnectionScope, MikroRepository, MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, itemsStream, rejectionOf } from '../support/calls'
import { sourceOf, TRow } from '../support/everyType'
import { connectionConfig } from '../support/knexLedger'
import { kyselyOf, registry } from '../support/streamTargets'
import { openTediousConnection } from '../support/tediousConnection'

class LoadedEntity extends BaseEntity {}
class CheckedEntity extends BaseEntity {}

const TIMES = ['at7', 'at3', 'at0', 'off7', 'off0', 'time7', 'time0']
const time = { type: 'datetime', nullable: true }
const entities = [
  new EntitySchema<any>({
    class: LoadedEntity,
    tableName: 'bl_loaded',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      word: { type: 'string', nullable: true },
      ...Object.fromEntries(TIMES.map((name) => [name, time])),
    },
  }),
  new EntitySchema<any>({
    class: CheckedEntity,
    tableName: 'bl_checked',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      word: { type: 'string' },
      amount: { type: 'integer' },
      parent: { type: 'integer' },
    },
  }),
]
const dropSql = 'drop table if exists bl_loaded, bl_checked, bl_parents, bl_log'
const createSql = `
  create table bl_parents (id int primary key);
  insert into bl_parents values (1);
  create table bl_log (word varchar(20));
  create table bl_checked (
    id int identity primary key, word varchar(20), amount int check (amount >= 0), parent int references bl_parents (id)
  );
  create table bl_loaded (
    id int identity primary key, word varchar(20) default 'left out',
    at7 datetime2, at3 datetime2(3), at0 datetime2(0), off7 datetimeoffset, off0 datetimeoffset(0), time7 time, time0 time(0)
  )
`
const savedSql = `
  select cast(at7 as datetime2(3)) as at7, at3, at0, cast(switchoffset(off7, 0) as datetime2(3)) as off7, cast(switchoffset(off0, 0) as datetime2(3)) as off0,
    convert(varchar(12), cast(time7 as time(3))) as time7, convert(varchar(12), time0) as time0
  from bl_loaded order by id
`

const tedious = { acquire: openTediousConnection, release: (connection: { close?: () => void }): void => connection.close?.() }

describe.skipIf(!isSqlServerConfigured()).each(['Knex', 'MikroORM'])('BulkLoad of %s', (library) => {
  let db: Knex
  let orm: MikroORM

  beforeAll(async () => {
    vi.stubEnv('TZ', 'Europe/Ljubljana')
    db = knex(connectionConfig('mssql'))
    await db.raw(dropSql)
    await db.raw(createSql)
    await db.raw('create trigger bl_log_words on bl_checked after insert as insert into bl_log select word from inserted')
    const { host, port, user, password, database: dbName } = connectionConfig('mssql').connection as Record<string, string>
    const driverOptions = { options: { trustServerCertificate: true } }
    orm = await MsSqlMikroORM.init({ entities, host, port: Number(port), user, password, dbName, allowGlobalContext: true, driverOptions })
  })

  beforeEach(async () => {
    await db.raw('truncate table bl_loaded; truncate table bl_checked; truncate table bl_log')
  })

  afterAll(async () => {
    await orm.close(true)
    await db.raw(dropSql)
    await db.destroy()
    vi.unstubAllEnvs()
  })

  type TOptions = Pick<IMssqlBulkInsertStrategyOptions, 'inspector' | 'bulkOptions'>

  function repository(options: TOptions = {}, entityClass: typeof LoadedEntity = LoadedEntity): IRepository<TRow, 'id'> {
    const table = entityClass === LoadedEntity ? 'bl_loaded' : 'bl_checked'
    const config = { table, primary: ['id'], entityClass, conditionRegistry: registry('mssql') }
    if (library === 'Knex') {
      const bulkInsertStrategy = new MssqlBulkInsertStrategy(options)
      return new KnexRepository<TRow, TRow, 'id'>(new KnexConnectionScope(db), new IdentityMapper<TRow>(), { ...config, bulkInsertStrategy })
    }
    const bulkInsertStrategy = new MssqlBulkLoadBulkInsertStrategy({ factory: tedious, ...options })
    const mapper = new IdentityMapper<TRow>() as unknown as IMapper<TRow, BaseEntity>
    return new MikroRepository<BaseEntity, TRow, 'id'>(new MikroConnectionScope(orm.em), mapper, { ...config, bulkInsertStrategy })
  }

  it.each(['2026-07-01T22:30:00.123Z', '2026-07-01T22:30:00.600Z', '2026-07-01T23:59:59.700Z'])(
    'stores the time %s to the millisecond, and rounds it in a column of lower precision as insert() does',
    async (text) => {
      const at = new Date(text)
      const row = Object.fromEntries(TIMES.map((name) => [name, at]))

      await repository().insert({ ...row })
      await repository().bulkInsert(sourceOf([{ ...row }]))

      const [inserted, loaded] = await db.raw<TRow[]>(savedSql)
      expect(loaded).toMatchObject({ at7: at, at3: at, off7: at })
      expect(loaded).toEqual(inserted)
    }
  )

  describe('a table with an INSERT trigger, a CHECK constraint and a foreign key', () => {
    const checked = { checkConstraints: true, fireTriggers: true }
    const good = { word: 'good', amount: 1, parent: 1 }

    it('by default the trigger does not run and nothing is checked', async () => {
      await repository({}, CheckedEntity).bulkInsert(
        sourceOf([good, { word: 'no check', amount: -1, parent: 1 }, { word: 'no key', amount: 1, parent: 99 }])
      )

      expect(await db('bl_checked').pluck('word').orderBy('id')).toEqual(['good', 'no check', 'no key'])
      expect(await db('bl_log').pluck('word')).toEqual([])
    })

    it('with checkConstraints and fireTriggers the trigger runs, and a row that breaks a constraint is refused', async () => {
      const strict = repository({ bulkOptions: checked }, CheckedEntity)

      expect(await strict.bulkInsert(sourceOf([good, { ...good, word: 'also good' }]))).toBe(2)
      const refusedByCheck = await rejectionOf(strict.bulkInsert(sourceOf([good, { ...good, amount: -1 }])))
      const refusedByKey = await rejectionOf(strict.bulkInsert(sourceOf([good, { ...good, parent: 99 }])))

      expect(refusedByCheck.message).toContain('CHECK constraint')
      expect(refusedByKey.message).toContain('FOREIGN KEY constraint')
      expect(await db('bl_checked').pluck('word').orderBy('id')).toEqual(['good', 'also good'])
      expect(await db('bl_log').pluck('word').orderBy('word')).toEqual(['also good', 'good'])
    })
  })

  it.runIf(library === 'Knex')('a first row without a value is refused before a connection is taken, so none is closed', async () => {
    const connectionId = async (): Promise<unknown> =>
      (await db.raw<TRow[]>('select connection_id from sys.dm_exec_connections where session_id = @@spid'))[0].connection_id
    const before = await connectionId()

    await rejectionOf(repository().bulkInsert(sourceOf([{ word: undefined }])))

    expect(await connectionId()).toEqual(before)
  })

  it.runIf(library === 'MikroORM')('called with the Kysely of a transaction: the rows belong to it, also when isInTransaction says no', async () => {
    const scope = new MikroConnectionScope(orm.em)
    const failure = new Error('the callback failed')

    const error = await rejectionOf(
      scope.transaction(async () => {
        const strategy = new MssqlBulkLoadBulkInsertStrategy({ factory: tedious })
        const target = { table: 'bl_loaded', objectToDBmapping: { word: 'word' } }
        await strategy.execute({ kysely: kyselyOf(scope), isInTransaction: false, stream: itemsStream([{ word: 'a' }]), ...target })
        throw failure
      })
    )

    expect(error).toBe(failure)
    expect(await db('bl_loaded').pluck('word')).toEqual([])
  })

  it.each<[string, TRow, string]>([
    ['an SQL fragment as a value', { word: sql`upper('secret')` }, 'cannot run the SQL fragment in the field "word"'],
    ['a first row without a value', { word: undefined }, 'The first row of bulkInsert() has undefined in every field'],
  ])('%s is refused', async (_name, row, message) => {
    const error = await rejectionOf(repository().bulkInsert(sourceOf([row])))

    expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
    expect(error.message).toContain(message)
    expect(error.message).not.toContain('secret')
    expect(await db('bl_loaded').pluck('word')).toEqual([])
  })

  describe('with an inspector of your own that does not say whether a column has a default', () => {
    const silent: IMssqlSchemaInspector = {
      inspect: async (table) => {
        const columns = await new MssqlSchemaInspector(db).inspect(table)
        return columns.map(({ hasDefault, ...column }) => column)
      },
    }

    it('undefined in every row gives the default', async () => {
      await repository({ inspector: silent }).bulkInsert(sourceOf([{ word: undefined, at0: null }]))

      expect(await db('bl_loaded').pluck('word')).toEqual(['left out'])
    })

    it('undefined in a later row only is refused, and the message says why', async () => {
      const error = await rejectionOf(repository({ inspector: silent }).bulkInsert(sourceOf([{ word: 'given' }, { word: undefined }])))

      expect(error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
      expect(error.message).toContain('Row 2 of bulkInsert() has undefined for the field "word", but the first row has a value')
      expect(error.message).toContain('The schema inspector does not say whether its column has a default')
      expect(await db('bl_loaded').pluck('word')).toEqual([])
    })
  })
})
