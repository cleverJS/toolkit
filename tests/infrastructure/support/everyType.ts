import { ArrayType, BaseEntity, Collection, EntitySchema, MikroORM, Ref, Type } from '@mikro-orm/core'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { Readable } from 'node:stream'
import type { Pool, PoolClient } from 'pg'

import { IBulkInsertStrategy, IdentityMapper, IMapper, MikroIdentityMapper } from '../../../src'
import { KnexConnectionScope, KnexRepository } from '../../../src/knex'
import { IMikroBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'

import { connectionConfig } from './knexLedger'
import { recordPostgresClientSql } from './sentSql'
import { registry } from './streamTargets'

export type TRow = Record<string, unknown>

export const MADE_AT = new Date('2020-02-03T04:05:06.789Z')

export class HouseEntity extends BaseEntity {
  declare public id: number
  declare public rows: Collection<EveryTypeEntity, HouseEntity>
}

export class EveryTypeEntity extends BaseEntity {
  declare public id: number
  declare public txt?: string | null
  declare public house?: Ref<HouseEntity> | null
}

class ShoutType extends Type<string, string> {
  public override convertToDatabaseValue(value: string): string {
    return `${value}!`
  }
}

class StarsType extends Type<number, number> {
  public convertToDatabaseValueSQL(key: string): string {
    return `repeat('*', ${key}::int)`
  }

  public override getColumnType(): string {
    return 'text'
  }
}

const schemas = [
  new EntitySchema<HouseEntity>({
    class: HouseEntity,
    tableName: 'et_houses',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: false },
      rows: { kind: '1:m', entity: () => EveryTypeEntity, mappedBy: 'house' },
    },
  }),
  new EntitySchema<any>({
    class: EveryTypeEntity,
    tableName: 'et_rows',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      bin: { type: 'blob', nullable: true },
      bytes: { type: 'uint8array', nullable: true },
      texts: { type: 'string[]', nullable: true },
      nums: { type: new ArrayType((item) => Number(item)), columnType: 'int[]', nullable: true },
      doc: { type: 'json', columnType: 'json', nullable: true },
      docb: { type: 'json', nullable: true },
      ts: { type: 'datetime', columnType: 'timestamp', nullable: true },
      tstz: { type: 'datetime', nullable: true },
      day: { type: 'date', nullable: true },
      amount: { type: 'decimal', nullable: true },
      big: { type: 'bigint', nullable: true },
      flag: { type: 'boolean', nullable: true },
      uid: { type: 'uuid', nullable: true },
      level: { enum: true, items: ['low', 'high'], columnType: 'et_level', nullable: true },
      txt: { type: 'text', nullable: true },
      dflt: { type: 'text', nullable: true },
      initial: { type: 'text', nullable: true, default: 'from the entity' },
      made: { type: 'datetime', nullable: true, onCreate: () => MADE_AT },
      mark: { type: 'text', nullable: true, onCreate: ({ txt }: TRow) => (txt === 'to mark' ? 'by the entity' : undefined) },
      total: { type: 'integer', generated: 'length(txt) stored', nullable: true },
      shout: { type: ShoutType, columnType: 'text', nullable: true },
      stars: { type: StarsType, nullable: true },
      house: { kind: 'm:1', entity: () => HouseEntity, ref: true, inversedBy: 'rows', nullable: true },
      home: { kind: 'm:1', entity: () => HouseEntity, ref: true, nullable: true },
    },
  }),
]

const createSql = `
  create type et_level as enum ('low', 'high');
  create domain et_doc as jsonb;
  create table et_houses (id int primary key);
  insert into et_houses values (7);
  create table et_rows (
    id serial primary key, bin bytea, bytes bytea, texts text[], nums int[], doc json, docb jsonb, own_doc et_doc,
    ts timestamp, tstz timestamptz, day date, amount numeric(12, 2), big bigint, flag boolean, uid uuid, level et_level,
    txt text, dflt text default 'from the column', initial text, made timestamptz, mark text,
    total int generated always as (length(txt)) stored, shout text, stars text,
    house_id int references et_houses, home_id int references et_houses
  );
`

const dropSql = `
  drop table if exists et_rows, et_houses;
  drop type if exists et_level; drop domain if exists et_doc;
`

export const mappers: [string, () => IMapper<TRow, EveryTypeEntity>][] = [
  ['IdentityMapper', () => new IdentityMapper<TRow>() as unknown as IMapper<TRow, EveryTypeEntity>],
  ['MikroIdentityMapper', () => new MikroIdentityMapper<TRow, EveryTypeEntity>(EveryTypeEntity)],
]

export type TEveryTypeRepository = MikroRepository<EveryTypeEntity, TRow, 'id'>

export interface IEveryType {
  db: Knex
  orm: MikroORM
  scope: MikroConnectionScope
  knexScope: KnexConnectionScope
  sent: string[]
  mikro: (mapper?: IMapper<TRow, EveryTypeEntity>, bulkInsertStrategy?: IMikroBulkInsertStrategy) => TEveryTypeRepository
  houses: (bulkInsertStrategy?: IMikroBulkInsertStrategy) => MikroRepository<HouseEntity, TRow, 'id'>
  knex: (table?: string, bulkInsertStrategy?: IBulkInsertStrategy<Knex>) => KnexRepository<TRow, TRow, 'id'>
  saved: () => Promise<string[]>
  empty: () => Promise<void>
  close: () => Promise<void>
}

export async function openEveryType({ forceUtcTimezone = true } = {}): Promise<IEveryType> {
  const sent: string[] = []
  const config = connectionConfig('postgresql', {}, 2)
  const { host, port, user, password, database: dbName } = config.connection as Record<string, string>
  const watch = (client: PoolClient): void => recordPostgresClientSql(client, sent)
  const afterCreate = (client: PoolClient, done: (error: null, client: PoolClient) => void): void => {
    watch(client)
    done(null, client)
  }
  const db = knex({ ...config, pool: { ...config.pool, afterCreate } })
  await db.raw(dropSql)
  await db.raw(createSql)
  const orm = await PostgreSqlMikroORM.init({
    entities: schemas,
    host,
    port: Number(port),
    user,
    password,
    dbName,
    pool: { min: 0, max: 2 },
    allowGlobalContext: true,
    forceUtcTimezone,
    logger: () => undefined,
    driverOptions: { onPoolCreated: (pool: Pool) => pool.on('connect', watch) },
  })
  const scope = new MikroConnectionScope(orm.em)
  const knexScope = new KnexConnectionScope(db)
  return {
    db,
    orm,
    scope,
    knexScope,
    sent,
    mikro: (mapper = mappers[0][1](), bulkInsertStrategy) =>
      new MikroRepository<EveryTypeEntity, TRow, 'id'>(scope, mapper, {
        entityClass: EveryTypeEntity,
        conditionRegistry: registry('postgresql'),
        bulkInsertStrategy,
      }),
    houses: (bulkInsertStrategy) =>
      new MikroRepository<HouseEntity, TRow, 'id'>(scope, new IdentityMapper<TRow>() as unknown as IMapper<TRow, HouseEntity>, {
        entityClass: HouseEntity,
        conditionRegistry: registry('postgresql'),
        bulkInsertStrategy,
      }),
    knex: (table = 'et_rows', bulkInsertStrategy) =>
      new KnexRepository<TRow, TRow, 'id'>(knexScope, new IdentityMapper<TRow>(), {
        table,
        primary: ['id'],
        conditionRegistry: registry('postgresql'),
        bulkInsertStrategy,
      }),
    saved: async () => {
      const { rows } = await db.raw<{ rows: { row: string }[] }>('select r::text as row from et_rows r order by id')
      return rows.map(({ row }) => row)
    },
    empty: async () => {
      await db.raw('truncate et_rows restart identity')
      sent.length = 0
    },
    close: async () => {
      await orm.close(true)
      await db.raw(dropSql)
      await db.destroy()
    },
  }
}

export function sourceOf(rows: TRow[]): Readable & AsyncIterable<TRow> {
  return Readable.from(rows)
}
