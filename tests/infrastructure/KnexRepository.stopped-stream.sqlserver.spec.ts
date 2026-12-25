import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { IdentityMapper } from '../../src'
import { KnexRepository } from '../../src/knex'

import { caught, firstRowsOf, isSqlServerConfigured, itemsStream, numberedItems, outcomeOf, settledWithin } from './support/calls'
import {
  closeKnexLedger,
  connectKnexLedger,
  IKnexItem,
  IKnexLedger,
  IViewRow,
  openKnexLedger,
  seedKnexLedger,
  withRowsView,
} from './support/knexLedger'

const ANSWER_MS = 3000
const ROWS = 3000

describe.skipIf(!isSqlServerConfigured()).each([1, 3])(
  'KnexRepository.stream() on SQL Server stopped after its first rows, pool of %i',
  (poolSize) => {
    let admin: IKnexLedger
    let ledger: IKnexLedger

    beforeAll(async () => {
      admin = await openKnexLedger('mssql')
    })

    afterAll(async () => {
      await closeKnexLedger(admin)
    })

    beforeEach(async () => {
      await seedKnexLedger(admin)
      await admin.items.bulkInsert(itemsStream<IKnexItem>(numberedItems('b', ROWS)))
      ledger = connectKnexLedger('mssql', {}, poolSize)
    })

    afterEach(async () => {
      await caught(settledWithin(ANSWER_MS, ledger.db.destroy()))
    })

    it('the next query answers', async () => {
      const rows = await firstRowsOf(ledger.items.stream<IKnexItem>({}), 10)

      expect(rows).toHaveLength(10)
      expect(await settledWithin(ANSWER_MS, ledger.items.count())).toBe(await admin.items.count())
    }, 15_000)

    it('the query fails in the rows nobody read: the next query answers', async () => {
      const seen = await withRowsView(
        admin,
        "cast(case when n = 19000 then 'x' else cast(n as varchar(10)) end as int)",
        async () => {
          const view = new KnexRepository<IViewRow, IViewRow, 'id'>(ledger.scope, new IdentityMapper<IViewRow>(), {
            table: 'kro_view_rows',
            primary: ['id'],
            conditionRegistry: ledger.conditionRegistry,
          })
          const rows = await firstRowsOf(view.stream<IViewRow>({}), 10)
          return { rows: rows.length, next: await outcomeOf(settledWithin(ANSWER_MS, ledger.items.count())) }
        },
        20_000
      )

      expect(seen).toEqual({ rows: 10, next: 'ok' })
    }, 15_000)
  }
)
