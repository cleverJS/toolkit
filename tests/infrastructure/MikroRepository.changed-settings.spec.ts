import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { MikroIdentityMapper } from '../../src'
import { MikroConnectionScope, MikroRepository } from '../../src/mikro'

import { where } from './support/calls'
import { connectionConfig, TDatabase } from './support/knexLedger'
import { databases, registry } from './support/streamTargets'

interface IPaint {
  id: number
  color: string
  liters: number
}

class PaintEntity extends BaseEntity {
  declare public id: number
  declare public color: string
  declare public liters: number
}

const PaintSchema = new EntitySchema<PaintEntity>({
  class: PaintEntity,
  tableName: 'cs_paints',
  properties: {
    id: { type: 'integer', primary: true, autoincrement: false },
    color: { type: 'string', length: 20 },
    liters: { type: 'integer' },
  },
})

const DATABASE_WITHOUT_THE_TABLE: Record<TDatabase, string> = { postgresql: 'postgres', mssql: 'master' }
const ERROR_OF_A_MISSING_TABLE = /relation "cs_paints" does not exist|Invalid object name '(\[?dbo\]?\.)?\[?cs_paints/

describe.each(databases)('MikroRepository with changed settings of MikroORM, on %s', (database) => {
  let db: Knex
  let orm: MikroORM

  async function paintsWith(settings: object): Promise<{ paints: MikroRepository<PaintEntity, IPaint, never>; scope: MikroConnectionScope }> {
    const { host, port, user, password, database: dbName } = connectionConfig(database).connection as unknown as Record<string, string>
    const common = {
      entities: [PaintSchema],
      host,
      port: Number(port),
      user,
      password,
      dbName,
      pool: { min: 0, max: 1 },
      logger: () => undefined,
      ...settings,
    }
    orm = await (database === 'mssql'
      ? MsSqlMikroORM.init({ ...common, driverOptions: { options: { trustServerCertificate: true } } })
      : PostgreSqlMikroORM.init(common))
    const scope = new MikroConnectionScope(orm.em)
    const paints = new MikroRepository<PaintEntity, IPaint, never>(scope, new MikroIdentityMapper<IPaint, PaintEntity>(PaintEntity), {
      entityClass: PaintEntity,
      conditionRegistry: registry(database),
    })
    return { paints, scope }
  }

  const saved = async (): Promise<IPaint> => (await db<IPaint>('cs_paints').where({ id: 1 }).first()) as IPaint

  beforeAll(async () => {
    db = knex(connectionConfig(database))
    await db.schema.dropTableIfExists('cs_paints')
    await db.schema.createTable('cs_paints', (table) => {
      table.integer('id').primary()
      table.string('color', 20).notNullable()
      table.integer('liters').notNullable()
    })
  })

  beforeEach(async () => {
    await db('cs_paints').delete()
    await db('cs_paints').insert({ id: 1, color: 'red', liters: 1 })
  })

  afterEach(() => orm.close(true))

  afterAll(async () => {
    await db.schema.dropTableIfExists('cs_paints')
    await db.destroy()
  })

  describe('disableIdentityMap', () => {
    it('updateOne() and updateById() save what they return', async () => {
      const { paints } = await paintsWith({ disableIdentityMap: true })

      await expect(paints.updateOne(where({ color: 'red' }), { liters: 2 })).resolves.toMatchObject({ liters: 2 })
      await expect(saved()).resolves.toMatchObject({ liters: 2 })

      await expect(paints.updateById(1, { liters: 3 })).resolves.toMatchObject({ liters: 3 })
      await expect(saved()).resolves.toMatchObject({ liters: 3 })
    })

    it('updateOne() saves in a transaction too', async () => {
      const { paints, scope } = await paintsWith({ disableIdentityMap: true })

      await scope.transaction(() => paints.updateOne(where({ id: 1 }), { liters: 2 }))

      await expect(saved()).resolves.toMatchObject({ liters: 2 })
    })
  })

  describe('resultCache.global', () => {
    it('updateOne() writes a value back that an earlier read has seen', async () => {
      const { paints } = await paintsWith({ resultCache: { global: 60_000 } })

      await paints.updateOne(where({ id: 1 }), { liters: 2 })
      await paints.updateOne(where({ id: 1 }), { liters: 1 })

      await expect(saved()).resolves.toMatchObject({ liters: 1 })
    })

    it.each<[string, (paints: MikroRepository<PaintEntity, IPaint, never>) => Promise<unknown>, unknown, unknown]>([
      ['findAll()', (paints) => paints.findAll(), [{ id: 1, color: 'red', liters: 1 }], []],
      ['findPartial()', (paints) => paints.findPartial({ select: ['color'] }), [{ color: 'red' }], []],
      ['findOne()', (paints) => paints.findOne(where({ color: 'red' })), { id: 1, color: 'red', liters: 1 }, null],
      ['findById()', (paints) => paints.findById(1), { id: 1, color: 'red', liters: 1 }, null],
      ['count()', (paints) => paints.count(), 1, 0],
      ['count() with a condition', (paints) => paints.count(where({ color: 'red' })), 1, 0],
    ])('%s asks the database each time', async (_name, read, before, after) => {
      const { paints } = await paintsWith({ resultCache: { global: 60_000 } })
      const first = JSON.parse(JSON.stringify(await read(paints))) as unknown

      await db('cs_paints').delete()

      expect(first).toMatchObject(before as object)
      await expect(read(paints)).resolves.toEqual(after)
    })
  })

  describe('replicas', () => {
    const replicas = [{ name: 'replica', dbName: DATABASE_WITHOUT_THE_TABLE[database] }]

    it('updateOne() and updateById() read from the primary database', async () => {
      const { paints } = await paintsWith({ replicas })

      await paints.updateOne(where({ color: 'red' }), { liters: 2 })
      await expect(saved()).resolves.toMatchObject({ liters: 2 })

      await paints.updateById(1, { liters: 3 })
      await expect(saved()).resolves.toMatchObject({ liters: 3 })
    })

    it('the other reads still go to the replica', async () => {
      const { paints } = await paintsWith({ replicas })

      await expect(paints.findAll()).rejects.toThrow(ERROR_OF_A_MISSING_TABLE)
      await expect(paints.count()).rejects.toThrow(ERROR_OF_A_MISSING_TABLE)
    })
  })
})
