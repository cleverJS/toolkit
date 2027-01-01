import knex, { Knex } from 'knex'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { isDeadlock, isForeignKeyViolation, isLockTimeout, isUniqueViolation, LockNotGrantedError, TransactionRolledBackError } from '../../src'

import { caught, isSqlServerConfigured, itemsStream, rejectionOf, where } from './support/calls'
import { closeKnexLedger, connectKnexLedger, IKnexItem, IKnexLedger, openKnexLedger, seedKnexLedger, TDatabase } from './support/knexLedger'
import { closeLedger, IItem, ILedger, openLedger, seedLedger } from './support/ledger'
import { holdLock, meetingOf, openTransaction } from './support/lockLedger'

interface IDoor {
  prefix: 'kro' | 'ro'
  uniqueViolations: Record<string, () => Promise<unknown>>
  insertOrphan: () => Promise<unknown>
  deleteParent: () => Promise<unknown>
  checkViolation: () => Promise<unknown>
  duplicateOf: (code: string) => Promise<unknown>
  execute: (text: string) => Promise<unknown>
  updateQty: (code: string) => Promise<unknown>
  scope: IKnexLedger['scope'] | ILedger['scope']
}

interface IOpened {
  door: IDoor
  seed: () => Promise<void>
  close: () => Promise<void>
}

type TOpen = (database: TDatabase) => Promise<IOpened>

function kyselyOf(ledger: ILedger): Kysely<any> {
  const em = ledger.scope.getConnection()
  return em.getTransactionContext<Kysely<any>>() ?? (em as unknown as { getKysely(): Kysely<any> }).getKysely()
}

async function openKnexDoor(database: TDatabase): Promise<IOpened> {
  const ledger = await openKnexLedger(database)
  const { items, parents, scope } = ledger
  const door: IDoor = {
    prefix: 'kro',
    scope,
    uniqueViolations: {
      'insert()': () => items.insert({ code: 'dup' }),
      'insertMany()': () => items.insertMany([{ code: 'new' }, { code: 'dup' }]),
      'bulkInsert()': () => items.bulkInsert(itemsStream<IKnexItem>([{ code: 'dup' }])),
      'bulkInsert() in a transaction': () => scope.transaction(() => items.bulkInsert(itemsStream<IKnexItem>([{ code: 'dup' }]))),
    },
    insertOrphan: () => items.insert({ code: 'orphan', parent_id: 99 }),
    deleteParent: () => parents.deleteById(1),
    checkViolation: () => items.insert({ code: 'minus', qty: -1 }),
    duplicateOf: async (code) => {
      await items.insert({ code })
      await items.insert({ code })
    },
    execute: async (text) => {
      await scope.getConnection().raw(text)
    },
    updateQty: (code) => items.update(where({ code }), { qty: 5 }),
  }
  return { door, seed: () => seedKnexLedger(ledger), close: () => closeKnexLedger(ledger) }
}

async function openMikroDoor(database: TDatabase): Promise<IOpened> {
  const ledger = await openLedger(database)
  const { items, parents, scope } = ledger
  const door: IDoor = {
    prefix: 'ro',
    scope,
    uniqueViolations: {
      'insert()': () => items.insert({ code: 'dup' }),
      'insertMany()': () => items.insertMany([{ code: 'new' }, { code: 'dup' }]),
      'bulkInsert()': () => items.bulkInsert(itemsStream<IItem>([{ code: 'dup' }])),
      'bulkInsert() in a transaction': () => scope.transaction(() => items.bulkInsert(itemsStream<IItem>([{ code: 'dup' }]))),
    },
    insertOrphan: () => items.bulkInsert(itemsStream<IItem>([{ code: 'orphan', parent: 99 }])),
    deleteParent: () => parents.deleteById(1),
    checkViolation: () => items.insert({ code: 'minus', qty: -1 }),
    duplicateOf: async (code) => {
      await items.insert({ code })
      await items.insert({ code })
    },
    execute: (text) => {
      const em = scope.getConnection()
      return em.getConnection().execute(text, [], 'all', em.getTransactionContext<object>())
    },
    updateQty: (code) => items.update(where({ code }), { qty: 5 }),
  }
  return { door, seed: () => seedLedger(ledger), close: () => closeLedger(ledger) }
}

async function openKyselyDoor(database: TDatabase): Promise<IOpened> {
  const ledger = await openLedger(database)
  const insert = (row: Record<string, unknown>): Promise<unknown> => kyselyOf(ledger).insertInto('ro_items').values(row).execute()
  const door: IDoor = {
    prefix: 'ro',
    scope: ledger.scope,
    uniqueViolations: { 'an insert': () => insert({ code: 'dup' }) },
    insertOrphan: () => insert({ code: 'orphan', parent_id: 99 }),
    deleteParent: () => kyselyOf(ledger).deleteFrom('ro_parents').where('id', '=', 1).execute(),
    checkViolation: () => insert({ code: 'minus', qty: -1 }),
    duplicateOf: async (code) => {
      await insert({ code })
      await insert({ code })
    },
    execute: (text) => sql.raw(text).execute(kyselyOf(ledger)),
    updateQty: (code) => kyselyOf(ledger).updateTable('ro_items').set({ qty: 5 }).where('code', '=', code).execute(),
  }
  return { door, seed: () => seedLedger(ledger), close: () => closeLedger(ledger) }
}

const doors: [string, TOpen][] = [
  ['Knex', openKnexDoor],
  ['MikroORM', openMikroDoor],
  ['Kysely', openKyselyDoor],
]
const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

const FOREIGN_KEY_WITH_CHECK = 'fk CHECK items'

function answers(error: unknown): { unique: boolean; foreignKey: boolean; deadlock: boolean; lockTimeout: boolean } {
  return {
    unique: isUniqueViolation(error),
    foreignKey: isForeignKeyViolation(error),
    deadlock: isDeadlock(error),
    lockTimeout: isLockTimeout(error),
  }
}

const NONE = { unique: false, foreignKey: false, deadlock: false, lockTimeout: false }

describe.each(databases)('real errors of %s', (database) => {
  describe.each(doors)('through %s', (engine, open) => {
    let opened: IOpened
    let door: IDoor

    beforeAll(async () => {
      opened = await open(database)
      door = opened.door
      const items = `${door.prefix}_items`
      const parents = `${door.prefix}_parents`
      await door.execute(`alter table ${items} add constraint ck_qty check (qty >= 0)`)
      await door.execute(`create table err_notes (parent_id integer constraint "${FOREIGN_KEY_WITH_CHECK}" references ${parents} (id))`)
    })

    afterAll(async () => {
      await door.execute('drop table err_notes')
      await opened.close()
    })

    beforeEach(async () => {
      await door.execute('delete from err_notes')
      await opened.seed()
    })

    it('a duplicate is a unique violation of that constraint and of no other', async () => {
      const name = `${door.prefix}_items_code_unique`

      for (const [call, fail] of Object.entries(door.uniqueViolations)) {
        const error = await rejectionOf(fail())
        expect({ call, ...answers(error) }).toEqual({ call, ...NONE, unique: true })
        expect({ call, named: isUniqueViolation(error, name) }).toEqual({ call, named: true })
        expect({ call, part: isUniqueViolation(error, name.slice(0, -1)) }).toEqual({ call, part: false })
        expect({ call, foreignKey: isForeignKeyViolation(error, name) }).toEqual({ call, foreignKey: false })
      }
    })

    it('a duplicate primary key is a unique violation', async () => {
      const error = await rejectionOf(door.execute(`insert into ${door.prefix}_parents (id) values (1)`))

      expect(answers(error)).toEqual({ ...NONE, unique: true })
    })

    it('a row without its parent is a foreign key violation of that constraint and of no other', async () => {
      const name = `${door.prefix}_items_parent_id_foreign`

      const error = await rejectionOf(door.insertOrphan())

      expect(answers(error)).toEqual({ ...NONE, foreignKey: true })
      expect(isForeignKeyViolation(error, name)).toBe(true)
      expect(isForeignKeyViolation(error, name.slice(0, -1))).toBe(false)
      expect(isForeignKeyViolation(error, 'id')).toBe(false)
      expect(isUniqueViolation(error, name)).toBe(false)
    })

    it('a delete of a parent in use is a foreign key violation, also when the constraint has CHECK in its name', async () => {
      await door.execute('insert into err_notes (parent_id) values (1)')

      const error = await rejectionOf(door.deleteParent())

      expect(answers(error)).toEqual({ ...NONE, foreignKey: true })
      expect(isForeignKeyViolation(error, FOREIGN_KEY_WITH_CHECK)).toBe(true)
      expect(isForeignKeyViolation(error, 'parent_id')).toBe(false)
    })

    it('a row that is locked by another transaction gives a lock timeout to a query that does not wait', async () => {
      const table = `${door.prefix}_items`
      const held = await openTransaction(door, () => door.updateQty('dup'))

      const query = database === 'mssql' ? `select * from ${table} with (updlock, nowait)` : `select * from ${table} for update nowait`
      const error = await rejectionOf(door.execute(query))
      await held.commit()

      expect(answers(error)).toEqual({ ...NONE, lockTimeout: true })
    })

    it('a named lock that is not granted in time is a lock timeout', async () => {
      const held = await holdLock(door, 'err-orders')

      const errors = [
        await rejectionOf(door.scope.transaction(() => door.scope.lock('err-orders', { waitMs: 0 }))),
        await rejectionOf(door.scope.transaction(() => caught(door.scope.lock('err-orders', { waitMs: 100 })))),
      ]
      await held.commit()

      expect(errors.map(answers)).toEqual([
        { ...NONE, lockTimeout: true },
        { ...NONE, lockTimeout: true },
      ])
    })

    it('a refused CHECK is none of the four', async () => {
      const error = await rejectionOf(door.checkViolation())

      expect(error.message).toContain('ck_qty')
      expect(answers(error)).toEqual(NONE)
      expect(isForeignKeyViolation(error, 'ck_qty')).toBe(false)
    })

    it('a name that only stands in the duplicate value does not match', async () => {
      const error = await rejectionOf(door.duplicateOf("'ux_name'"))

      expect(isUniqueViolation(error)).toBe(true)
      expect(isUniqueViolation(error, 'ux_name')).toBe(false)
    })

    it.skipIf(engine === 'Kysely')('a violation caught inside scope.transaction() is found in the TransactionRolledBackError', async () => {
      const error = await rejectionOf(door.scope.transaction(() => caught(Object.values(door.uniqueViolations)[0]())))

      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(answers(error)).toEqual({ ...NONE, unique: true })
    })

    it('several failed statements in one request are looked through', async () => {
      const duplicate = `insert into ${door.prefix}_items (code) values ('dup')`
      const error = await rejectionOf(door.execute(`${duplicate}; ${duplicate}`))

      expect(answers(error)).toEqual({ ...NONE, unique: true })
      expect(isUniqueViolation(error, `${door.prefix}_items_code_unique`)).toBe(true)
    })

    it('of two transactions that update two rows in opposite orders, one gets a deadlock', { timeout: 15_000 }, async () => {
      await door.execute(`insert into ${door.prefix}_items (code) values ('a')`)
      await door.execute(`insert into ${door.prefix}_items (code) values ('b')`)

      const errors = await errorsOfOppositeOrders(door, (code) => door.updateQty(code))

      expect(errors.map(answers)).toEqual([{ ...NONE, deadlock: true }])
    })

    const onSqlServer = it.runIf(database === 'mssql')
    const onPostgres = it.runIf(database === 'postgresql')

    onSqlServer('a deadlock on scope.lock() is a deadlock', { timeout: 15_000 }, async () => {
      const errors = await errorsOfOppositeOrders(door, (name) => door.scope.lock(name, { waitMs: 10_000 }))

      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(LockNotGrantedError)
      expect(answers(errors[0])).toEqual({ ...NONE, deadlock: true })
    })

    onPostgres('a lost race under "repeatable read" (40001) counts as a deadlock', async () => {
      const readThenLoseTheRace = async (): Promise<void> => {
        await door.execute(`select * from ${door.prefix}_items`)
        await updateFromOutside(`${door.prefix}_items`)
        await door.updateQty('dup')
      }

      const error = await rejectionOf(door.scope.transaction(readThenLoseTheRace, { isolationLevel: 'repeatable read' }))

      expect(error).toMatchObject({ code: '40001' })
      expect(answers(error)).toEqual({ ...NONE, deadlock: true })
    })

    onPostgres('a RESTRICT violation (23001) is a foreign key violation', async () => {
      const error = await rejectionOf(
        door.execute("do $$ begin raise exception 'still used' using errcode = 'restrict_violation', constraint = 'fk_used'; end $$")
      )

      expect(answers(error)).toEqual({ ...NONE, foreignKey: true })
      expect(isForeignKeyViolation(error, 'fk_used')).toBe(true)
    })
  })
})

async function errorsOfOppositeOrders(door: IDoor, take: (name: string) => Promise<unknown>): Promise<unknown[]> {
  const bothHold = meetingOf(2)
  const takeBoth = (first: string, second: string): Promise<void> =>
    door.scope.transaction(async () => {
      await take(first)
      await bothHold()
      await take(second)
    })
  const results = await Promise.allSettled([takeBoth('a', 'b'), takeBoth('b', 'a')])
  return results.filter((result) => result.status === 'rejected').map(({ reason }) => reason as unknown)
}

async function updateFromOutside(table: string): Promise<void> {
  const { db } = connectKnexLedger('postgresql')
  try {
    await db(table).where({ code: 'dup' }).update({ qty: 1 })
  } finally {
    await db.destroy()
  }
}

describe('real errors of a database the functions do not know', () => {
  let db: Knex

  beforeAll(async () => {
    db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true })
    await db.schema.createTable('items', (table) => {
      table.string('code').unique()
    })
    await db('items').insert({ code: 'dup' })
  })

  afterAll(async () => {
    await db.destroy()
  })

  it('a duplicate in SQLite gives false', async () => {
    const error = await rejectionOf(db('items').insert({ code: 'dup' }))

    expect(error).toMatchObject({ code: 'SQLITE_CONSTRAINT_UNIQUE' })
    expect(answers(error)).toEqual(NONE)
  })
})
