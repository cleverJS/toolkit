import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, IMapper, IRepository, TransactionRolledBackError } from '../../../src'
import { KnexRepository, MssqlBulkInsertStrategy } from '../../../src/knex'
import { MikroRepository, MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, rejectionOf, settledWithin } from '../support/calls'
import { EveryTypeEntity, IEveryType, mappers, openEveryType, sourceOf, TRow } from '../support/everyType'
import { numberedNotes } from '../support/otherCalls'
import {
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  INote,
  INotes,
  IServer,
  IStreamTarget,
  knexNotes,
  mikroNotes,
  notesInBatches,
  openServer,
  openTarget,
  registry,
  savedNotes,
  TTarget,
} from '../support/streamTargets'
import { openTediousConnection } from '../support/tediousConnection'

const TEST_MS = 30_000
const CODE = 'ERR_BULK_INSERT_FIELDS'
const BATCH = 100

type TWay = [name: string, target: TTarget, open: (target: IStreamTarget, keepNulls?: boolean) => INotes]

const byDefault = (target: IStreamTarget): INotes => target.notes
const inBatches = (target: IStreamTarget): INotes => notesInBatches(target, BATCH)
const tedious = { acquire: openTediousConnection, release: (connection: { close?: () => void }): void => connection.close?.() }
const bulkLoadOfKnex = (target: IStreamTarget, keepNulls?: boolean): INotes =>
  knexNotes(target, 'ss_notes', new MssqlBulkInsertStrategy({ bulkOptions: { keepNulls } }))
const bulkLoadOfMikro = (target: IStreamTarget, keepNulls?: boolean): INotes =>
  mikroNotes(target, new MssqlBulkLoadBulkInsertStrategy({ bulkOptions: { keepNulls } }))
const bulkLoadWithFactory = (target: IStreamTarget, keepNulls?: boolean): INotes =>
  mikroNotes(target, new MssqlBulkLoadBulkInsertStrategy({ factory: tedious, bulkOptions: { keepNulls } }))

const allWays: TWay[] = [
  ['Knex with COPY', ['Knex', 'postgresql'], byDefault],
  ['Knex in batches', ['Knex', 'postgresql'], inBatches],
  ['MikroORM with COPY', ['MikroORM', 'postgresql'], byDefault],
  ['MikroORM in batches', ['MikroORM', 'postgresql'], inBatches],
  ['Knex with BulkLoad', ['Knex', 'mssql'], bulkLoadOfKnex],
  ['Knex in batches', ['Knex', 'mssql'], inBatches],
  ['MikroORM with BulkLoad', ['MikroORM', 'mssql'], bulkLoadOfMikro],
  ['MikroORM with a factory and BulkLoad', ['MikroORM', 'mssql'], bulkLoadWithFactory],
  ['MikroORM in batches', ['MikroORM', 'mssql'], inBatches],
]
const ways = allWays.filter(([, [, database]]) => database === 'postgresql' || isSqlServerConfigured())

function notesOf(rows: TRow[]): Readable & AsyncIterable<INote> {
  return Readable.from(rows)
}

const lastWithoutExtra: TRow[] = [...numberedNotes('row', 2500).map((row) => ({ ...row, extra: 'x' })), { text: 'last' }]

describe.each(ways)('all rows of a bulkInsert() have the same fields, %s on %s', (name, [library, database], open) => {
  const isBulkLoad = name.endsWith('BulkLoad')
  const isInBatches = name.endsWith('batches')
  let server: IServer
  let target: IStreamTarget
  let notes: INotes

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  beforeEach(async () => {
    await server.firstColumn('delete from ss_notes')
    target = await openTarget([library, database])
    notes = open(target)
  })

  afterEach(async () => {
    await target.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  const savedExtras = (): Promise<unknown[]> => server.firstColumn('select extra from ss_notes order by id')

  it('the last of many rows has a field less: refused, the source ends, and the next insert works', async () => {
    const source = notesOf(lastWithoutExtra)

    const error = await rejectionOf(settledWithin(5000, notes.bulkInsert(source)))

    expect(error).toMatchObject({ code: CODE })
    expect(error.message).toContain('Row 2501 of bulkInsert() has no field "extra"')
    expect(source.destroyed).toBe(true)
    const saved = (await savedNotes(server)).length
    expect(saved % BATCH).toBe(0)
    expect(saved).toBeLessThanOrEqual(isInBatches ? 2500 : 0)
    expect(await notes.bulkInsert(notesOf([{ text: 'next' }]))).toBe(1)
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it('the refusal, caught in a transaction: the transaction can only roll back', async () => {
    const seen: { error?: Error } = {}

    const error = await rejectionOf(
      target.scope.transaction(async () => {
        await target.notes.insert({ text: 'before' })
        seen.error = await rejectionOf(notes.bulkInsert(notesOf(lastWithoutExtra)))
      })
    )

    expect(seen.error).toMatchObject({ code: CODE })
    expect(error).toBeInstanceOf(TransactionRolledBackError)
    expect(error.cause).toBe(seen.error)
    expect(await savedNotes(server)).toEqual([])
  })

  it('the order of the fields does not matter', async () => {
    const rows = [
      { text: 'a', extra: 'x' },
      { extra: 'y', text: 'b' },
    ]
    expect(await notes.bulkInsert(notesOf(rows))).toBe(2)

    expect(await savedExtras()).toEqual(['x', 'y'])
  })

  it('a field that no row has gets the default of its column, and an explicit null stays null, as with insert()', async () => {
    await notes.bulkInsert(notesOf([{ text: 'a' }, { text: 'b' }]))
    await notes.bulkInsert(
      notesOf([
        { text: 'c', extra: null },
        { text: 'd', extra: 'given' },
      ])
    )
    await notes.insert({ text: 'e', extra: null })

    expect(await savedExtras()).toEqual(['left out', 'left out', null, 'given', null])
  })

  const withUndefined = [
    { text: 'a', extra: 'given' },
    { text: 'b', extra: undefined },
  ]

  it('undefined in every row for a column with a default gives the default', async () => {
    const count = await notes.bulkInsert(
      notesOf([
        { text: 'a', extra: undefined },
        { text: 'b', extra: undefined },
      ])
    )

    expect(count).toBe(2)
    expect(await savedExtras()).toEqual(['left out', 'left out'])
  })

  it.runIf(!isBulkLoad)('undefined in some rows for a column with a default gives them the default', async () => {
    await notes.bulkInsert(notesOf(withUndefined))
    await notes.bulkInsert(
      notesOf([
        { text: 'c', extra: undefined },
        { text: 'd', extra: null },
      ])
    )

    expect(await savedExtras()).toEqual(['given', 'left out', 'left out', null])
  })

  it.runIf(isBulkLoad).each<[string, TRow[], string]>([
    [
      'a value in the first row and undefined later',
      withUndefined,
      'Row 2 of bulkInsert() has undefined for the field "extra", but the first row has a value',
    ],
    [
      'undefined in the first row and a value later',
      [...withUndefined].reverse(),
      'Row 2 of bulkInsert() has a value for the field "extra", but the first row has undefined',
    ],
    [
      'undefined in the first row and null later',
      [
        { text: 'a', extra: undefined },
        { text: 'b', extra: null },
      ],
      'Row 2 of bulkInsert() has a value for the field "extra", but the first row has undefined',
    ],
  ])('for a column with a default, %s is refused, because BulkLoad loads a column in all rows or in none', async (_name, rows, message) => {
    const error = await rejectionOf(settledWithin(5000, notes.bulkInsert(notesOf(rows))))

    expect(error).toMatchObject({ code: CODE })
    expect(error.message).toContain(message)
    expect(error.message).not.toContain('given')
    expect(await savedNotes(server)).toEqual([])
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })

  it.runIf(isBulkLoad)('keepNulls: false of the caller wins: null and undefined give the default', async () => {
    await open(target, false).bulkInsert(notesOf([...withUndefined, { text: 'c', extra: null }]))

    expect(await savedExtras()).toEqual(['given', 'left out', 'left out'])
  })

  it.runIf(library === 'Knex')('a field that is no column of the table fails at the first row', async () => {
    const error = await rejectionOf(settledWithin(5000, notes.bulkInsert(notesOf([{ text: 'a', nonsense: 'secret' }]))))

    expect(error.message).toContain('nonsense')
    expect(await savedNotes(server)).toEqual([])
    expect(await answerOf(target, server)).toEqual(ANSWERS)
  })
})

describe('the fields of a row count after the hook and the mapper', () => {
  let library: IEveryType

  beforeAll(async () => {
    library = await openEveryType()
  })

  beforeEach(async () => {
    await library.empty()
  })

  afterAll(async () => {
    await library.close()
  })

  type TOpen = (beforeInsert: (row: TRow) => TRow) => IRepository<TRow, 'id'>
  const base = { table: 'et_rows', primary: ['id'], entityClass: EveryTypeEntity }
  const repositories: [string, TOpen][] = [
    [
      'KnexRepository',
      (beforeInsert) =>
        new KnexRepository(library.knexScope, new IdentityMapper<TRow>(), { ...base, conditionRegistry: registry(), hooks: { beforeInsert } }),
    ],
    ...mappers.map<[string, TOpen]>(([mapperName, mapper]) => [
      `MikroRepository with ${mapperName}`,
      (beforeInsert) => new MikroRepository(library.scope, mapper(), { ...base, conditionRegistry: registry(), hooks: { beforeInsert } }),
    ]),
  ]

  it.each<[string, (mapper: IMapper<TRow, any>) => IRepository<TRow, 'id'>]>([
    ['KnexRepository', (mapper) => new KnexRepository<TRow, TRow, 'id'>(library.knexScope, mapper, { ...base, conditionRegistry: registry() })],
    ['MikroRepository', (mapper) => library.mikro(mapper)],
  ])('%s: a row for which the mapper gives nothing is an error, and nothing is saved', async (_name, repositoryWith) => {
    const skipping = repositoryWith({
      toDomain: (entity: TRow) => entity,
      toEntity: (row) => (row.txt === 'skip' ? undefined : row) as TRow,
      toPersistence: () => ({}),
      getFieldMapping: () => undefined,
    })

    const first = await rejectionOf(skipping.bulkInsert(sourceOf([{ txt: 'skip' }, { txt: 'b' }])))
    const later = await rejectionOf(skipping.bulkInsert(sourceOf([{ txt: 'a' }, { txt: 'skip' }])))

    expect(first.message).toContain('Row 1 of bulkInsert() is missing')
    expect(later.message).toContain('Row 2 of bulkInsert() is missing')
    expect(await library.saved()).toEqual([])
  })

  it.each(repositories)('%s: a hook can give all rows the same fields, and it can take one away', async (_name, open) => {
    const completed = open((row) => ({ dflt: null, ...row }))
    const damaged = open(({ dflt, ...row }) => (dflt === 'drop' ? row : { ...row, dflt }))

    expect(await completed.bulkInsert(sourceOf([{ txt: 'a' }, { txt: 'b', dflt: 'x' }]))).toBe(2)
    const error = await rejectionOf(
      damaged.bulkInsert(
        sourceOf([
          { txt: 'c', dflt: 'x' },
          { txt: 'd', dflt: 'drop' },
        ])
      )
    )

    expect(error).toMatchObject({ code: CODE })
    expect(error.message).toContain('Row 2 of bulkInsert() has no field "dflt"')
    expect(await library.db('et_rows').select('txt', 'dflt').orderBy('id')).toEqual([
      { txt: 'a', dflt: null },
      { txt: 'b', dflt: 'x' },
    ])
  })
})
