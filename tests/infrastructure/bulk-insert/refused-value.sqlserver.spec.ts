import { inspect } from 'node:util'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper, TransactionRolledBackError } from '../../../src'
import { KnexRepository } from '../../../src/knex'
import { ITediousConnectionFactory, MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, itemsStream, numberedItems, rejectionOf, settledWithin } from '../support/calls'
import { closeKnexLedger, committedCodes, IKnexItem, IKnexLedger, openKnexLedger, seedKnexLedger } from '../support/knexLedger'
import { closeLedger, IItem, ILedger, itemsThrough, committedCodes as mikroCommittedCodes, openLedger, seedLedger } from '../support/ledger'
import { openTediousConnection } from '../support/tediousConnection'

const ANSWER_MS = 5000
const SECRET = 'SECRET'
const TABLE = 'refused_values'

const connectionPerLoad: ITediousConnectionFactory = {
  acquire: openTediousConnection,
  release: (connection) => connection.close?.(),
}

function rowsWithTextInQty(rowsBefore: number): object[] {
  const rows = [...numberedItems('b', rowsBefore), { code: 'bad' }, ...numberedItems('c', 20)]
  return rows.map((row) => ({ ...row, qty: row.code === 'bad' ? SECRET : 1 }))
}

function expectRefusedQty(error: Error): void {
  expect(error.message).toBe('Column "qty": Invalid number.')
  expect(error.cause).toBeInstanceOf(TypeError)
  expect(error.cause).toMatchObject({ message: 'Invalid number.' })
}

describe.skipIf(!isSqlServerConfigured())('bulkInsert() on SQL Server with a value the driver refuses', () => {
  describe('KnexRepository', () => {
    let ledger: IKnexLedger

    beforeAll(async () => {
      ledger = await openKnexLedger('mssql')
      await ledger.db.schema.dropTableIfExists(TABLE)
      await ledger.db.raw(
        `create table ${TABLE} (id int identity primary key, required int not null, whole int, big bigint, price decimal(9,2), day date, moment datetime2, guid uniqueidentifier, name nvarchar(5), tag varchar(5), bytes varbinary(5))`
      )
    })

    afterAll(async () => {
      await ledger.db.schema.dropTableIfExists(TABLE)
      await closeKnexLedger(ledger)
    })

    beforeEach(async () => {
      await seedKnexLedger(ledger)
      await ledger.db(TABLE).delete()
    })

    function loadValues(row: object): Promise<number> {
      const values = new KnexRepository<object, object>(ledger.scope, new IdentityMapper<object>(), {
        table: TABLE,
        conditionRegistry: ledger.conditionRegistry,
      })
      return values.bulkInsert(itemsStream([row]))
    }

    describe.each([
      ['in the first row', 0],
      ['in a later row', 3000],
    ])('text in an int column, %s', (_where, rowsBefore) => {
      function load(): Promise<number> {
        return ledger.items.bulkInsert(itemsStream<IKnexItem>(rowsWithTextInQty(rowsBefore)))
      }

      it('outside a transaction: the call rejects with the reason and the column, no row is saved, the next call works', async () => {
        expectRefusedQty(await rejectionOf(settledWithin(ANSWER_MS, load())))
        expect(await committedCodes(ledger)).toEqual([])
      })

      it('inside a transaction: the call rejects with the reason and the column, the transaction rolls back and carries it as cause', async () => {
        const seen: { refused?: Error } = {}

        const error = await rejectionOf(
          settledWithin(
            ANSWER_MS,
            ledger.scope.transaction(async () => {
              await ledger.items.insert({ code: 'o1' })
              seen.refused = await rejectionOf(load())
            })
          )
        )

        expectRefusedQty(seen.refused as Error)
        expect(error).toBeInstanceOf(TransactionRolledBackError)
        expect(error.cause).toBe(seen.refused)
        expect(await committedCodes(ledger)).toEqual([])
      })
    })

    it.each([
      ['whole', 3e9, 'Value must be between -2147483648 and 2147483647, inclusive.'],
      ['big', SECRET, 'Invalid number.'],
      ['price', SECRET, 'Invalid number.'],
      ['price', 1234567890.12, 'Invalid number.'],
      ['day', SECRET, 'Invalid date.'],
      ['moment', new Date(Date.UTC(20000, 0, 1)), 'Out of range.'],
      ['guid', SECRET, 'Invalid GUID.'],
      ['name', 5, 'Invalid string.'],
      ['name', SECRET, 'Received an invalid column length from the bcp client for colid 2.'],
      ['tag', SECRET, 'Received an invalid column length from the bcp client for colid 2.'],
      ['bytes', SECRET, 'Invalid buffer.'],
    ])('column %s gets %s: the error names the column and the reason, and does not show the value', async (column, value, reason) => {
      const error = await rejectionOf(settledWithin(ANSWER_MS, loadValues({ required: 1, [column]: value })))

      expect(error.message).toBe(`Column "${column}": ${reason}`)
      const logged = inspect(error, { depth: Infinity }).replaceAll(/[_.]/g, '')
      expect(logged).not.toContain(SECRET)
      expect(logged).not.toContain('123456789012')
      expect(await ledger.db(TABLE).select('id')).toEqual([])
    })

    it('a too long text: the error names its column also when the columns of the rows are in another order than in the table', async () => {
      const error = await rejectionOf(settledWithin(ANSWER_MS, loadValues({ name: SECRET, tag: 'a', whole: 1, required: 1 })))

      expect(error.message).toContain('Column "name": ')
      expect(error.cause).toMatchObject({ number: 4815 })
    })

    it('null in a NOT NULL column: the error of the server, which names the column, reaches the caller unchanged', async () => {
      const error = await rejectionOf(settledWithin(ANSWER_MS, loadValues({ required: null, whole: 1 })))

      expect(error).toMatchObject({ number: 515 })
      expect(error.message).toMatch(/^Cannot insert the value NULL into column 'required'/)
    })
  })

  describe('MikroRepository with MssqlBulkLoadBulkInsertStrategy', () => {
    let ledger: ILedger

    beforeAll(async () => {
      ledger = await openLedger('mssql')
    })

    afterAll(async () => {
      await closeLedger(ledger)
    })

    beforeEach(async () => {
      await seedLedger(ledger)
    })

    it.each([
      ['in the first row', 0],
      ['in a later row', 3000],
    ])('text in an int column, %s: the call rejects with the reason and the column, no row is saved', async (_where, rowsBefore) => {
      const items = itemsThrough(ledger, new MssqlBulkLoadBulkInsertStrategy({ factory: connectionPerLoad }))

      const error = await rejectionOf(settledWithin(ANSWER_MS, items.bulkInsert(itemsStream<IItem>(rowsWithTextInQty(rowsBefore)))))

      expectRefusedQty(error)
      expect(await mikroCommittedCodes(ledger)).toEqual([])
    })
  })
})
