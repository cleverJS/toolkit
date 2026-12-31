import { BaseEntity, EntitySchema, MikroORM, Type } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import knex, { Knex } from 'knex'
import type { Connection } from 'tedious'

import { IdentityMapper, IMapper, IRepository } from '../../../src'
import { allowBulkLoad, IMikroBulkInsertStrategy, MikroConnectionScope, MikroRepository } from '../../../src/mikro'

import { MADE_AT, TRow } from './everyType'
import { connectionConfig } from './knexLedger'
import { recordBulkLoads, recordSqlServerSql } from './sentSql'
import { registry } from './streamTargets'

export class MssqlTypesEntity extends BaseEntity {}
export class MssqlTableEntity extends BaseEntity {}
export class MssqlOddEntity extends BaseEntity {}

class TrimmedType extends Type<string, string> {
  public override convertToDatabaseValue(value: string): string {
    return typeof value === 'string' ? value.trim() : value
  }
}

export const columnTypes = {
  bin: 'varbinary(max)',
  bin5: 'varbinary(5)',
  fixed5: 'binary(5)',
  ch5: 'char(5)',
  nch5: 'nchar(5)',
  vc20: 'varchar(20)',
  nvc20: 'nvarchar(20)',
  cyrillic: 'varchar(20) collate Cyrillic_General_CI_AS',
  utf8: 'varchar(20) collate Latin1_General_100_CI_AS_SC_UTF8',
  trimmed: 'nvarchar(20)',
  vmax: 'varchar(max)',
  nmax: 'nvarchar(max)',
  doc: 'nvarchar(max)',
  dt: 'datetime',
  small_dt: 'smalldatetime',
  dt0: 'datetime2(0)',
  dt3: 'datetime2(3)',
  dt7: 'datetime2(7)',
  off7: 'datetimeoffset',
  day: 'date',
  time7: 'time',
  amount: 'decimal(38, 10)',
  price: 'Numeric(10, 2)',
  cash: 'money',
  coins: 'smallmoney',
  dbl: 'float',
  sgl: 'real',
  flag: 'bit',
  tiny: 'tinyint',
  num: 'int',
  big: 'bigint',
  uid: 'uniqueidentifier',
}

export type TColumn = keyof typeof columnTypes

const columnsOfType: Record<string, TColumn[]> = {
  blob: ['bin', 'bin5', 'fixed5'],
  json: ['doc'],
  datetime: ['dt', 'small_dt', 'dt0', 'dt3', 'dt7', 'off7', 'day', 'time7'],
  decimal: ['amount', 'price', 'cash', 'coins'],
  number: ['dbl', 'sgl', 'tiny'],
  boolean: ['flag'],
  integer: ['num'],
  bigint: ['big'],
}

function propertyOf(name: string, columnType: string): object {
  const [type = 'string'] = Object.entries(columnsOfType).find(([, columns]) => columns.includes(name as TColumn)) ?? []
  return { type: name === 'trimmed' ? TrimmedType : type, columnType: columnType.split(' collate ')[0], nullable: true }
}

const given = Object.entries(columnTypes).map(([name, columnType]): [string, object] => [name, propertyOf(name, columnType)])

const schemas = [
  new EntitySchema<any>({
    class: MssqlTypesEntity,
    tableName: 'mt_types',
    properties: {
      ...Object.fromEntries(given),
      id: { type: 'integer', primary: true, autoincrement: true },
      dflt: { type: 'string', nullable: true },
      initial: { type: 'string', nullable: true, default: 'from the entity' },
      made: { type: 'datetime', nullable: true, onCreate: () => MADE_AT },
    },
  }),
  new EntitySchema<any>({
    class: MssqlTableEntity,
    tableName: 'mt_table',
    hasTriggers: true,
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      txt: { type: 'string', nullable: true },
      dflt: { type: 'string', nullable: true },
      other: { type: 'string', nullable: true },
      num: { type: 'integer', nullable: true },
    },
  }),
  new EntitySchema<any>({
    class: MssqlOddEntity,
    tableName: 'mt odd',
    properties: {
      id: { type: 'integer', primary: true, autoincrement: true },
      lower: { type: 'string', fieldName: 'my order', nullable: true },
      upper: { type: 'string', fieldName: 'My Order', nullable: true },
    },
  }),
]

const createSql = `
  create table mt_types (
    id int identity primary key, ${Object.entries(columnTypes)
      .map(([name, type]) => `${name} ${type} null`)
      .join(', ')},
    dflt nvarchar(20) null default 'from the column', initial nvarchar(20) null, made datetime2 null
  )
`
export const tableSql = `
  create table mt_table (id int identity primary key, txt nvarchar(20) null, dflt nvarchar(20) null default 'of the column', other nvarchar(20) null default 'too', num int null)
`

export const oddSql = `
  create table [mt odd] (
    id int identity primary key, [my order] nvarchar(20) null
  )
`

export interface IEveryMssqlType {
  db: Knex
  orm: MikroORM
  scope: MikroConnectionScope
  sent: string[]
  types: (bulkInsertStrategy?: IMikroBulkInsertStrategy) => IRepository<TRow, 'id'>
  table: (bulkInsertStrategy?: IMikroBulkInsertStrategy) => IRepository<TRow, 'id'>
  odd: (bulkInsertStrategy?: IMikroBulkInsertStrategy) => IRepository<TRow, 'id'>
  savedBytes: () => Promise<TRow[]>
  close: () => Promise<void>
}

interface IOptions {
  database?: string
  user?: string
  password?: string
  keepsTables?: boolean
  onCreateConnection?: (connection: unknown) => Promise<void>
}

export async function openEveryMssqlType({
  keepsTables = false,
  onCreateConnection = allowBulkLoad,
  ...login
}: IOptions = {}): Promise<IEveryMssqlType> {
  const sent: string[] = []
  const config = connectionConfig('mssql', {}, 2)
  const connection: Record<string, string> = { ...(config.connection as Record<string, string>), ...login }
  const { host, port, user, password, database: dbName } = connection
  const db = knex({ ...config, connection })
  const dropTables = async (): Promise<void> => {
    if (!keepsTables) {
      await db.raw('drop table if exists mt_types, mt_table, [mt odd]')
    }
  }
  await dropTables()
  if (!keepsTables) {
    await db.raw(createSql)
    await db.raw(tableSql)
  }
  const orm = await MsSqlMikroORM.init({
    entities: schemas,
    host,
    port: Number(port),
    user,
    password,
    dbName,
    pool: { min: 0, max: 1 },
    allowGlobalContext: true,
    logger: () => undefined,
    driverOptions: { options: { trustServerCertificate: true } },
    onCreateConnection: (connection) => {
      recordSqlServerSql(connection as Connection, sent)
      recordBulkLoads(connection as Connection, sent)
      return onCreateConnection(connection)
    },
  })
  const scope = new MikroConnectionScope(orm.em)
  const mapper = new IdentityMapper<TRow>() as unknown as IMapper<TRow, BaseEntity>
  const repositoryOf =
    (entityClass: typeof MssqlTypesEntity) =>
    (bulkInsertStrategy?: IMikroBulkInsertStrategy): IRepository<TRow, 'id'> =>
      new MikroRepository<BaseEntity, TRow, 'id'>(scope, mapper, { entityClass, conditionRegistry: registry('mssql'), bulkInsertStrategy })
  const bytesOf = [...Object.keys(columnTypes), 'dflt', 'initial', 'made'].map((name) => `convert(varbinary(max), ${name}) as ${name}`)

  return {
    db,
    orm,
    scope,
    sent,
    types: repositoryOf(MssqlTypesEntity),
    table: repositoryOf(MssqlTableEntity),
    odd: repositoryOf(MssqlOddEntity),
    savedBytes: async () => {
      const rows = await db.raw<TRow[]>(`select ${bytesOf.join(', ')} from mt_types order by id`)
      return rows.map((row) =>
        Object.fromEntries(Object.entries(row).map(([name, bytes]) => [name, (bytes as Buffer | null)?.toString('hex') ?? null]))
      )
    },
    close: async () => {
      await orm.close(true)
      await dropTables()
      await db.destroy()
    },
  }
}
