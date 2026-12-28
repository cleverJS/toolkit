import { raw } from '@mikro-orm/core'
import { describe, expect, it } from 'vitest'

import { numberedInserts } from '../../src/infrastructure/insert/numberedInserts'

const SAME_ROWS = 'insert into [own].[orders] ([code], [status id]) output inserted.[id] values (?, ?), (?, ?)'
const DEFAULT = raw('default')

interface IStatement {
  sql: string
  params: unknown[]
}

async function textsOf(sql: string, params: unknown[], count = 2, withoutDefault: string[] = []): Promise<IStatement[]> {
  const merges = await numberedInserts({ sql, params }, count, () => Promise.resolve((column) => withoutDefault.includes(column)))
  return (merges ?? []).map(({ sql, params }) => ({ sql, params }))
}

describe('numberedInserts', () => {
  it('turns the insert of MikroORM into a merge that returns the number of each row', async () => {
    expect(await textsOf(SAME_ROWS, ['a', 1, 'b', null])).toEqual([
      {
        sql:
          'merge into [own].[orders] using (values (?, ?, ?), (?, ?, ?)) as s ([code], [status id], [__toolkit_row]) on 1 = 0 ' +
          'when not matched then insert ([code], [status id]) values (s.[code], s.[status id]) output inserted.[id], s.[__toolkit_row];',
        params: ['a', 1, 0, 'b', null, 1],
      },
    ])
  })

  it('rows with a default in different columns go in a merge each, and keep their numbers', async () => {
    const sql = 'insert into [orders] ([code], [note]) output inserted.[id] values (?, ?), (?, ?), (?, ?)'

    const merges = await textsOf(sql, ['a', DEFAULT, 'b', 'given', 'c', DEFAULT], 3)

    expect(merges.map(({ params }) => params)).toEqual([
      ['a', 0, 'c', 2],
      ['b', 'given', 1],
    ])
    expect(merges[0].sql).toContain('as s ([code], [__toolkit_row])')
    expect(merges[0].sql).toContain('insert ([code], [note]) values (s.[code], default)')
  })

  it('a column that has no default in the table gets null in place of the word default, so the rows stay together', async () => {
    const sql = 'insert into [orders] ([code], [note], [size]) output inserted.[id] values (?, ?, ?), (?, ?, ?)'

    const merges = await textsOf(sql, ['a', DEFAULT, DEFAULT, 'b', 'given', DEFAULT], 2, ['[note]', '[size]'])

    expect(merges.map(({ params }) => params)).toEqual([['a', null, 0, 'b', 'given', 1]])
    expect(merges[0].sql).toContain('insert ([code], [note], [size]) values (s.[code], s.[note], default)')
  })

  it('beside a trigger, the numbers go through the table that MikroORM makes for the returned rows', async () => {
    const sql =
      'select top(0) [t].[id] into #out from [orders] as t left join [orders] on 0 = 1; ' +
      'insert into [orders] ([code]) output inserted.[id] into #out values (?), (?); ' +
      'select [t].[id] from #out as t; select @@rowcount as [__mikro_orm_row_count__]; drop table #out'

    expect(await textsOf(sql, ['a', 'b'])).toEqual([
      {
        sql:
          'select top(0) [t].[id], 0 as [__toolkit_row] into #out from [orders] as t left join [orders] on 0 = 1; ' +
          'merge into [orders] using (values (?, ?), (?, ?)) as s ([code], [__toolkit_row]) on 1 = 0 ' +
          'when not matched then insert ([code]) values (s.[code]) output inserted.[id], s.[__toolkit_row] into #out; ' +
          'select [t].[id], [t].[__toolkit_row] from #out as t; select @@rowcount as [__mikro_orm_row_count__]; drop table #out',
        params: ['a', 0, 'b', 1],
      },
    ])
  })

  it.each([
    ['another number of rows', SAME_ROWS, ['a', 1, 'b', 2], 3],
    ['another number of values', SAME_ROWS, ['a', 1, 'b'], 2],
    ['SQL around a value', 'insert into [orders] ([a]) output inserted.[id] values (upper(?)), (?)', ['a', 'b'], 2],
    ['a bracket in a name', 'insert into [orders] ([a]]b]) output inserted.[id] values (?), (?)', ['a', 'b'], 2],
    ['nothing returned', 'insert into [orders] ([a]) values (?), (?)', ['a', 'b'], 2],
    ['a statement before the insert', `set identity_insert [own].[orders] on; ${SAME_ROWS}`, ['a', 1, 'b', 2], 2],
  ])('a statement of another form is left alone: %s', async (_name, sql, params, count) => {
    expect(await numberedInserts({ sql, params }, count, () => Promise.reject(new Error('the table is not looked at')))).toBeUndefined()
  })
})
