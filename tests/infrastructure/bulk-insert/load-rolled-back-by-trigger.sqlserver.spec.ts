import { Readable } from 'node:stream'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { TransactionRolledBackError } from '../../../src'
import { MssqlBulkInsertStrategy } from '../../../src/knex'
import { MssqlBulkLoadBulkInsertStrategy } from '../../../src/mikro'
import { isSqlServerConfigured, rejectionOf, settledWithin } from '../support/calls'
import {
  answerOf,
  ANSWERS,
  dropStreamTables,
  INote,
  INotes,
  IServer,
  IStreamTarget,
  knexNotes,
  mikroNotes,
  openServer,
  openTarget,
  savedNotes,
  TLibrary,
} from '../support/streamTargets'

const WAIT_MS = 5000

const noteTrigger = `create trigger ss_notes_check on ss_notes after insert as
  set nocount on
  if exists (select 1 from inserted where text = 'rolled back')
  begin
    raiserror('refused by the trigger', 16, 1)
    rollback transaction
  end
  if exists (select 1 from inserted where text = 'raised') raiserror('refused by the trigger', 16, 1)`

function rowsWith(text: string): Readable & AsyncIterable<INote> {
  return Readable.from([{ text: 'loaded' }, { text }]) as Readable & AsyncIterable<INote>
}

function strictNotes(target: IStreamTarget): INotes {
  const options = { bulkOptions: { fireTriggers: true } }
  return target.library === 'Knex'
    ? knexNotes(target, 'ss_notes', new MssqlBulkInsertStrategy(options))
    : mikroNotes(target, new MssqlBulkLoadBulkInsertStrategy(options))
}

describe.skipIf(!isSqlServerConfigured()).each<TLibrary>(['MikroORM', 'Knex'])(
  'a BulkLoad with fireTriggers that fails in a transaction of %s, pool of one',
  (library) => {
    let server: IServer
    let target: IStreamTarget
    let notes: INotes

    beforeAll(async () => {
      server = await openServer('mssql')
      await dropStreamTables(server)
      await server.firstColumn('create table ss_notes (id int identity primary key, text varchar(60) not null unique, extra varchar(20))')
      await server.firstColumn(noteTrigger)
    })

    afterAll(async () => {
      await dropStreamTables(server)
      await server.close()
    })

    beforeEach(async () => {
      await server.firstColumn('truncate table ss_notes')
      target = await openTarget([library, 'mssql'])
      notes = strictNotes(target)
    })

    afterEach(() => target.close())

    const insertPlain = (text: string): Promise<unknown> => target.execute(`insert into ss_notes (text) values ('${text}')`)

    it('the trigger rolls back: the caller gets the error of the load, nothing is saved, and the pool opens another connection', async () => {
      const error = await rejectionOf(
        settledWithin(
          WAIT_MS,
          target.scope.transaction(async () => {
            await insertPlain('outer')
            await notes.bulkInsert(rowsWith('rolled back'))
          })
        )
      )

      expect(error).toMatchObject({ number: 3609 })
      expect(await answerOf(target, server)).toEqual(ANSWERS)
      expect(target.connections).toHaveLength(2)
      expect(await savedNotes(server)).toEqual([])
      await settledWithin(
        WAIT_MS,
        target.scope.transaction(() => notes.bulkInsert(rowsWith('next')))
      )
      expect(await savedNotes(server)).toEqual(['loaded', 'next'])
    })

    it('the trigger rolls back in a nested transaction whose error is caught: the outer one is refused, nothing is saved, the pool works', async () => {
      const seen: { nested?: Error; next?: Error } = {}

      const error = await rejectionOf(
        settledWithin(
          WAIT_MS,
          target.scope.transaction(async () => {
            await insertPlain('outer')
            seen.nested = await rejectionOf(target.scope.transaction(() => notes.bulkInsert(rowsWith('rolled back'))))
            seen.next = await rejectionOf(notes.count())
          })
        )
      )

      expect(seen.nested).toMatchObject({ number: 3609 })
      expect(seen.next).toBeInstanceOf(TransactionRolledBackError)
      expect(error).toBeInstanceOf(TransactionRolledBackError)
      expect(error.cause).toBe(seen.nested)
      expect(await answerOf(target, server)).toEqual(ANSWERS)
      expect(await savedNotes(server)).toEqual([])
    })

    it.each([
      ['the trigger raises an error', 'raised', 50000],
      ['a unique key refuses a row', 'loaded', 2627],
    ])('%s in a nested transaction: the outer one goes on on the same connection and is saved', async (_what, text, number) => {
      const seen: { nested?: Error } = {}

      await settledWithin(
        WAIT_MS,
        target.scope.transaction(async () => {
          await insertPlain('outer')
          seen.nested = await rejectionOf(target.scope.transaction(() => notes.bulkInsert(rowsWith(text))))
          await insertPlain('after')
        })
      )

      expect(seen.nested).toMatchObject({ number })
      expect(await answerOf(target, server)).toEqual(ANSWERS)
      expect(target.connections).toHaveLength(1)
      expect(await savedNotes(server)).toEqual(['outer', 'after'])
    })
  }
)
