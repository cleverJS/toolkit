import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { MssqlBulkInsertStrategy } from '../../../src/knex'
import { MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured } from '../support/calls'
import { numberedNotes } from '../support/otherCalls'
import {
  createStreamTables,
  dropStreamTables,
  INotes,
  IServer,
  IStreamTarget,
  knexNotes,
  mikroNotes,
  openServer,
  openTarget,
  TTarget,
} from '../support/streamTargets'
import { openTediousConnection } from '../support/tediousConnection'

const ROWS = 200_000
const LONGEST_SHARE = 0.4
const TEST_MS = 60_000

const tedious = { acquire: openTediousConnection, release: (connection: { close?: () => void }): void => connection.close?.() }

const allWays: [string, TTarget, (target: IStreamTarget) => INotes][] = [
  ['COPY of Knex', ['Knex', 'postgresql'], ({ notes }) => notes],
  ['COPY of MikroORM', ['MikroORM', 'postgresql'], ({ notes }) => notes],
  ['BulkLoad of MikroORM on its own connection', ['MikroORM', 'mssql'], ({ notes }) => notes],
  ['BulkLoad of Knex', ['Knex', 'mssql'], (target) => knexNotes(target, 'ss_notes', new MssqlBulkInsertStrategy())],
  [
    'BulkLoad of MikroORM with a factory',
    ['MikroORM', 'mssql'],
    (target) => mikroNotes(target, new MssqlBulkLoadBulkInsertStrategy({ factory: tedious })),
  ],
]
const ways = allWays.filter(([, [, database]]) => database === 'postgresql' || isSqlServerConfigured())

async function longestWaitAsShareOf(work: () => Promise<unknown>): Promise<number> {
  const started = performance.now()
  let last = started
  let longest = 0
  const note = (): void => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }
  const timer = setInterval(note, 5)
  try {
    await work()
  } finally {
    clearInterval(timer)
    note()
  }
  return longest / (last - started)
}

describe.each(ways)('%s with rows that are in memory already', (_name, [library, database], open) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
    if (database === 'postgresql') {
      await server.firstColumn('alter table ss_notes drop constraint ss_notes_pkey, drop constraint ss_notes_text_key')
    }
  }, TEST_MS)

  afterEach(async () => {
    await target.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  it(
    `${ROWS} rows do not keep a timer waiting for ${LONGEST_SHARE} of the time they take`,
    async () => {
      target = await openTarget([library, database])
      const notes = open(target)
      const rows = numberedNotes('row', ROWS)
      await notes.bulkInsert(Readable.from(numberedNotes('first', 1)))

      const share = await longestWaitAsShareOf(() => notes.bulkInsert(Readable.from(rows)))

      expect(Number((await server.firstColumn('select count(*) from ss_notes'))[0])).toBe(ROWS + 1)
      expect(share).toBeLessThan(LONGEST_SHARE)
    },
    TEST_MS
  )
})
