import { isRaw, raw, type RawQueryFragment } from '@mikro-orm/core'

interface INumberedRow {
  values: unknown[]
  number: number
}

interface IInsert {
  table: string
  columns: string[]
  output: string
  rows: INumberedRow[]
}

type TStatement = Pick<RawQueryFragment, 'sql' | 'params'>
type TComplete = (merge: string) => string
export type TDefaultIsNull = (column: string) => boolean

export const ROW_NUMBER = '__toolkit_row'

const INSERT = /^insert into (\[.+?\]) \((\[.+?\])\) output (inserted\.\[.+?\]) values (\(.+\))$/s
const INSERT_BESIDE_TRIGGER =
  /^(select top\(0\) \[t\]\..+?\])( into #out from \[.+?; )(insert into .+?\]) into #out( values \(.+\))(; select \[t\]\..+?\])( from #out as t; .+)$/s
const BRACKET_IN_NAME = ']]'
const BETWEEN_NAMES = /(?<=\]), /

export async function numberedInserts(
  { sql, params }: TStatement,
  count: number,
  lookAtTable: (table: string) => Promise<TDefaultIsNull>
): Promise<RawQueryFragment[] | undefined> {
  const [, made, from, head, values, read, rest] = INSERT_BESIDE_TRIGGER.exec(sql) ?? []
  const insert = parsed(head ? head + values : sql, params, count)
  if (!insert) {
    return undefined
  }
  const besideTrigger = (merge: string): string => `${made}, 0 as [${ROW_NUMBER}]${from}${merge} into #out${read}, [t].[${ROW_NUMBER}]${rest}`
  const complete = head ? besideTrigger : (merge: string): string => `${merge};`
  const rows = isUneven(insert) ? withNulls(insert, await lookAtTable(insert.table)) : insert.rows
  return groupedByDefaults(rows).map((group) => mergeOf({ ...insert, rows: group }, complete))
}

function parsed(sql: string, params: unknown[], count: number): IInsert | undefined {
  const [, table, names, output, values] = INSERT.exec(sql) ?? []
  if (!values || sql.includes(BRACKET_IN_NAME)) {
    return undefined
  }
  const columns = names.split(BETWEEN_NAMES)
  const width = columns.length
  if (values !== listOf(count, placeholders(width)) || params.length !== count * width) {
    return undefined
  }
  const rows = Array.from({ length: count }, (_row, number) => ({ values: params.slice(number * width, (number + 1) * width), number }))
  return { table, columns, output, rows }
}

function isUneven({ rows }: IInsert): boolean {
  return groupedByDefaults(rows).length > 1
}

function withNulls({ columns, rows }: IInsert, defaultIsNull: TDefaultIsNull): INumberedRow[] {
  const takesNull = columns.map((column, index) => defaultIsNull(column) && rows.some(({ values }) => !isDefault(values.at(index))))
  return rows.map(({ values, number }) => ({
    values: values.map((value, index) => (takesNull.at(index) && isDefault(value) ? null : value)),
    number,
  }))
}

function groupedByDefaults(rows: INumberedRow[]): INumberedRow[][] {
  const groups = new Map<string, INumberedRow[]>()
  for (const row of rows) {
    const defaults = row.values.map(isDefault).join()
    const group = groups.get(defaults) ?? []
    group.push(row)
    groups.set(defaults, group)
  }
  return [...groups.values()]
}

function mergeOf({ table, columns, output, rows }: IInsert, complete: TComplete): RawQueryFragment {
  const defaults = rows[0].values.map(isDefault)
  const givenOf = <T>(list: T[]): T[] => list.filter((_item, index) => !defaults.at(index))
  const names = [...givenOf(columns), `[${ROW_NUMBER}]`]
  const written = columns.map((column, index) => (defaults.at(index) ? 'default' : `s.${column}`))
  const merge =
    `merge into ${table} using (values ${listOf(rows.length, placeholders(names.length))}) as s (${names.join(', ')}) on 1 = 0 ` +
    `when not matched then insert (${columns.join(', ')}) values (${written.join(', ')}) output ${output}, s.[${ROW_NUMBER}]`

  return raw(
    complete(merge),
    rows.flatMap(({ values, number }) => [...givenOf(values), number])
  )
}

function isDefault(value: unknown): boolean {
  return isRaw(value) && value.sql.toLowerCase() === 'default'
}

function placeholders(width: number): string {
  return `(${listOf(width, '?')})`
}

function listOf(count: number, item: string): string {
  return Array<string>(count).fill(item).join(', ')
}
