import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { IRepository, Paginator } from '../../src'

import { drain, isSqlServerConfigured, noFailingRow, where } from './support/calls'
import { closeKnexLedger, IKnexLedger, openKnexLedger, withRowsView as withKnexRowsView } from './support/knexLedger'
import { closeLedger, ILedger, IViewRow, openLedger, TDatabase, withRowsView as withMikroRowsView } from './support/ledger'

const ROWS = 250

type TRows = IRepository<IViewRow, 'id'>
type TPayload = Parameters<TRows['stream']>[0]

const pages: [string, TPayload, number[]][] = [
  ['the first page', { paginator: new Paginator({ page: 1, perPage: 3 }), sort: { id: 'asc' } }, [1, 2, 3]],
  ['a later page', { paginator: new Paginator({ page: 3, perPage: 2 }), sort: { id: 'desc' } }, [246, 245]],
  ['a page of one row', { paginator: new Paginator({ page: 4, perPage: 1 }), sort: { id: 'asc' } }, [4]],
  [
    'a page longer than one chunk of the driver',
    { paginator: new Paginator({ page: 2, perPage: 120 }), sort: { id: 'asc' } },
    Array.from({ length: 120 }, (_value, index) => index + 121),
  ],
  ['a last page that is not full', { paginator: new Paginator({ page: 3, perPage: 124 }), sort: { id: 'asc' } }, [249, 250]],
  ['a page after the last row', { paginator: new Paginator({ page: 9, perPage: 100 }), sort: { id: 'asc' } }, []],
  ['a page of a filtered list', { condition: where({ id: 7 }), paginator: new Paginator({ page: 1, perPage: 5 }), sort: { id: 'asc' } }, [7]],
]

const databases: TDatabase[] = isSqlServerConfigured() ? ['postgresql', 'mssql'] : ['postgresql']

async function idsOf(rows: TRows, payload: TPayload): Promise<number[]> {
  return ((await drain(rows.stream<IViewRow>(payload))) as IViewRow[]).map(({ id }) => id)
}

describe.each(databases)('MikroRepository.stream() with a paginator on %s', (database) => {
  let ledger: ILedger
  let knexLedger: IKnexLedger

  beforeAll(async () => {
    ledger = await openLedger(database)
    knexLedger = await openKnexLedger(database)
  })

  afterAll(async () => {
    await closeLedger(ledger)
    await closeKnexLedger(knexLedger)
  })

  it.each(pages)('%s has the same rows as KnexRepository.stream()', async (_name, payload, expected) => {
    const streamed = {
      mikro: await withMikroRowsView(ledger, noFailingRow, (_viewLedger, rows) => idsOf(rows, payload), ROWS),
      knex: await withKnexRowsView(knexLedger, noFailingRow, (rows) => idsOf(rows, payload), ROWS),
    }

    expect(streamed).toEqual({ mikro: expected, knex: expected })
  })

  it('works inside a transaction, and the next call of the transaction runs', async () => {
    const seen = await withMikroRowsView(
      ledger,
      noFailingRow,
      (viewLedger, rows) =>
        viewLedger.scope.transaction(async () => {
          const ids = await idsOf(rows, { paginator: new Paginator({ page: 2, perPage: 2 }), sort: { id: 'asc' } })
          return { ids, count: await rows.count() }
        }),
      ROWS
    )

    expect(seen).toEqual({ ids: [3, 4], count: ROWS })
  })

  it.runIf(database === 'postgresql')('sends LIMIT and OFFSET on PostgreSQL, and no OFFSET for the first page', async () => {
    const sent = await withMikroRowsView(
      ledger,
      noFailingRow,
      async (viewLedger, rows) => {
        viewLedger.sqlTexts.length = 0
        await idsOf(rows, { paginator: new Paginator({ page: 1, perPage: 3 }), sort: { id: 'asc' } })
        await idsOf(rows, { paginator: new Paginator({ page: 2, perPage: 3 }), sort: { id: 'asc' } })
        return [...viewLedger.sqlTexts]
      },
      ROWS
    )

    expect(sent.filter((text) => text.includes('ro_view_rows'))).toEqual([
      expect.stringMatching(/ for select \* from "ro_view_rows" order by "id" asc limit \$1$/),
      expect.stringMatching(/ for select \* from "ro_view_rows" order by "id" asc limit \$1 offset \$2$/),
    ])
  })
})
