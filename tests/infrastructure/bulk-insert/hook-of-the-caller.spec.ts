import { AsyncLocalStorage } from 'node:async_hooks'
import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { sleep } from '../support/calls'
import {
  createStreamTables,
  dropStreamTables,
  INote,
  IServer,
  IStreamTarget,
  knexNotes,
  mikroNotes,
  openServer,
  openTarget,
  targets,
} from '../support/streamTargets'

const ROWS = 5000
const ROWS_PER_PAUSE = 500
const ROW_WITH_ITS_OWN = 2500
const TEST_MS = 30_000

const caller = new AsyncLocalStorage<string>()
const hooks = { beforeInsert: (row: INote): INote => ({ ...row, extra: row.extra ?? caller.getStore() ?? 'nobody' }) }

async function* slowRows(prefix: string): AsyncGenerator<Partial<INote>> {
  for (let row = 0; row < ROWS; row++) {
    if (row % ROWS_PER_PAUSE === 0) {
      await sleep(1)
    }
    const text = `${prefix} ${row} ${'x'.repeat(30)}`
    yield row === ROW_WITH_ITS_OWN ? { text, extra: 'its own' } : { text }
  }
}

describe.each(targets)('a beforeInsert hook that reads who calls, bulkInsert() of %s on %s without a configured strategy', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  beforeEach(async () => {
    target = await openTarget([library, database], { poolSize: 2 })
  })

  afterEach(async () => {
    await target.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  it('two calls at once: each row gets the caller of its own insert, and a value that a row brings stays', async () => {
    const notes = library === 'Knex' ? knexNotes(target, 'ss_notes', undefined, hooks) : mikroNotes(target, undefined, hooks)
    const insertAs = (name: string): Promise<number> => {
      const source = Readable.from(slowRows(name)) as Readable & AsyncIterable<INote>
      return caller.run(name, () => notes.bulkInsert(source))
    }

    expect(await Promise.all([insertAs('anna'), insertAs('boris')])).toEqual([ROWS, ROWS])

    for (const name of ['anna', 'boris']) {
      const saved = await server.firstColumn(
        `select concat(extra, ' ', count(*)) from ss_notes where text like '${name} %' group by extra order by extra`
      )
      expect(new Set(saved)).toEqual(new Set([`${name} ${ROWS - 1}`, 'its own 1']))
    }
  })
})
