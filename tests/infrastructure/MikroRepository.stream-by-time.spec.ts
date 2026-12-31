import { Condition, ConditionBuilder } from '@cleverjs/condition-builder'
import { BaseEntity, EntitySchema, MikroORM } from '@mikro-orm/core'
import { MikroORM as MsSqlMikroORM } from '@mikro-orm/mssql'
import { MikroORM as PostgreSqlMikroORM } from '@mikro-orm/postgresql'
import knex, { Knex } from 'knex'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { IdentityMapper, IMapper, IRepository } from '../../src'
import { KnexConnectionScope, KnexRepository } from '../../src/knex'
import { MikroConnectionScope, MikroRepository } from '../../src/mikro'

import { drain } from './support/calls'
import { connectionConfig, TDatabase } from './support/knexLedger'
import { databases, registry } from './support/streamTargets'

interface ITimed {
  id: number
}

class TimedEntity extends BaseEntity {}

const columnsOf: Record<TDatabase, Record<string, string>> = {
  mssql: {
    old: 'datetime',
    minutes: 'smalldatetime',
    seconds: 'datetime2(0)',
    millis: 'datetime2(3)',
    ticks: 'datetime2(7)',
    zoned: 'datetimeoffset(7)',
    zoned_millis: 'datetimeoffset(3)',
    day: 'date',
  },
  postgresql: { ticks: 'timestamp', seconds: 'timestamp(0)', zoned: 'timestamptz', day: 'date' },
}

const SAVED_TIMES = [
  ...['.000', '.001', '.002', '.003', '.004', '.005', '.006', '.007', '.0075', '.008', '.009', '.010', '.0101'].map(
    (part) => `2026-07-01 22:30:31${part}`
  ),
  '2026-06-30 22:00:00',
  '2026-07-01 00:00:00',
  '2026-07-01 22:30:00',
  '2026-07-02 00:00:00',
  '2026-07-02 00:30:31.002',
  '2026-07-02 04:00:31.007',
]

const LIMITS = [
  ...Array.from({ length: 11 }, (_value, millisecond) => new Date(Date.UTC(2026, 6, 1, 22, 30, 31, millisecond))),
  new Date('2026-07-01T00:00:00.000Z'),
  new Date('2026-06-30T22:00:00.000Z'),
  new Date('2026-07-01T22:30:00.000Z'),
]

const OPERATORS = ['$eq', '$ne', '$gt', '$gte', '$lt', '$lte']

const byNumber = (a: number, b: number): number => a - b

function conditionsFor(column: string): Condition[] {
  const where = (operator: string, value: Date | Date[]): Condition => ConditionBuilder.create({ [column]: { [operator]: value } } as never).build()
  return [
    ...LIMITS.flatMap((limit) => OPERATORS.map((operator) => where(operator, limit))),
    ...['$between', '$notbetween'].map((operator) => where(operator, [LIMITS[2], LIMITS[7]])),
  ]
}

function idsOf(rows: unknown[]): number[] {
  return (rows as ITimed[]).map(({ id }) => id).sort(byNumber)
}

async function rowsOf(timed: IRepository<ITimed, 'id'>, column: string): Promise<Record<'found' | 'streamed', [Condition, number[]][]>> {
  const found: [Condition, number[]][] = []
  const streamed: [Condition, number[]][] = []
  for (const condition of conditionsFor(column)) {
    found.push([condition, idsOf(await timed.findAll({ condition }))])
    streamed.push([condition, idsOf(await drain(timed.stream({ condition })))])
  }
  return { found, streamed }
}

const timeZones: [string, object][] = [
  ['the default time zone', {}],
  ['the time zone of the process', { forceUtcTimezone: false }],
  ['a time zone in the configuration', { forceUtcTimezone: false, timezone: '+05:30' }],
]

describe.each(databases)('MikroRepository.stream() with a Date in the condition, on %s', (database) => {
  const columns = columnsOf[database]
  let db: Knex

  beforeAll(async () => {
    vi.stubEnv('TZ', 'Europe/Ljubljana')
    db = knex(connectionConfig(database))
    await db.schema.dropTableIfExists('st_timed')
    const definitions = Object.entries(columns).map(([name, type]) => `${name} ${type} null`)
    await db.raw(`create table st_timed (id int primary key, ${definitions.join(', ')})`)
    for (const [id, time] of SAVED_TIMES.entries()) {
      const values = Object.keys(columns).map(() => `cast('${time}' as ${database === 'mssql' ? 'datetime2(7)' : 'timestamp'})`)
      await db.raw(`insert into st_timed values (${id}, ${values.join(', ')})`)
    }
  })

  afterAll(async () => {
    await db.schema.dropTableIfExists('st_timed')
    await db.destroy()
    vi.unstubAllEnvs()
  })

  it.each(Object.entries(columns))('KnexRepository, %s (%s): stream() and findAll() give the same rows too', async (column) => {
    const timed = new KnexRepository<ITimed, ITimed, 'id'>(new KnexConnectionScope(db), new IdentityMapper<ITimed>(), {
      table: 'st_timed',
      primary: ['id'],
      conditionRegistry: registry(database),
    })

    const { found, streamed } = await rowsOf(timed, column)

    expect(streamed).toEqual(found)
  })

  describe.each(timeZones)('with %s', (_zone, options) => {
    let orm: MikroORM
    let timed: MikroRepository<BaseEntity, ITimed, 'id'>

    beforeAll(async () => {
      const { host, port, user, password, database: dbName } = connectionConfig(database).connection as unknown as Record<string, string>
      const properties = Object.entries(columns).map(([name, columnType]) => [name, { type: 'datetime', columnType, nullable: true }])
      const entity = new EntitySchema<any>({
        class: TimedEntity,
        tableName: 'st_timed',
        properties: { id: { type: 'integer', primary: true }, ...(Object.fromEntries(properties) as object) },
      })
      const common = { entities: [entity], host, port: Number(port), user, password, dbName, pool: { min: 0, max: 1 }, logger: () => undefined }
      orm = await (database === 'mssql'
        ? MsSqlMikroORM.init({ ...common, ...options, driverOptions: { options: { trustServerCertificate: true } } })
        : PostgreSqlMikroORM.init({ ...common, ...options }))
      const mapper = new IdentityMapper<ITimed>() as unknown as IMapper<ITimed, BaseEntity>
      timed = new MikroRepository(new MikroConnectionScope(orm.em.fork()), mapper, {
        entityClass: TimedEntity,
        conditionRegistry: registry(database),
      })
    })

    afterAll(() => orm.close(true))

    it.each(Object.entries(columns))('%s (%s): it gives the rows that findAll() gives, for every operator', async (column) => {
      const { found, streamed } = await rowsOf(timed, column)

      expect(streamed).toEqual(found)
      expect(new Set(found.map(([, ids]) => ids.length)).size).toBeGreaterThan(2)
    })
  })
})
