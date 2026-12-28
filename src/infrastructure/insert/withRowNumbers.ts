import { type EntityManager, isRaw, raw } from '@mikro-orm/core'

import { columnFinder } from '../bulk-insert/shared/mssqlColumns'

import { numberedInserts, ROW_NUMBER, type TDefaultIsNull } from './numberedInserts'

type TRow = Record<string, unknown>
type TArguments = [params?: unknown[], method?: string, transaction?: unknown, loggerContext?: unknown]

interface IInsertResult {
  affectedRows: number
  row?: TRow
  rows?: TRow[]
  insertedIds?: unknown[]
}

interface IColumn {
  name: string
  default_is_null: number
}

interface ISqlDriver {
  nativeInsertMany(entityName: unknown, data: TRow[], options?: object): Promise<IInsertResult>
  execute<T = IInsertResult>(statement: unknown, ...rest: TArguments): Promise<T>
}

const OWN_FORK = { clear: true, keepTransactionContext: true }
const NOT_NUMBERED = new Error('This insert cannot number its rows, so none of them was sent')
const MERGE_REFUSED = new Set([358, 404, 11719])
const COLUMNS_OF_TABLE = `
  select c.name, iif(c.default_object_id = 0 and c.is_identity = 0 and c.is_computed = 0, 1, 0) as default_is_null
  from sys.tables t join sys.columns c on c.object_id = t.object_id
  where t.object_id = object_id(?) and parsename(?, 3) is null
`

export function withRowNumbers(em: EntityManager): EntityManager {
  const driver = em.getDriver() as unknown as ISqlDriver
  const nativeInsertMany: ISqlDriver['nativeInsertMany'] = (entityName, data, options) => insertNumbered(driver, entityName, data, options)
  const fork = em.fork(OWN_FORK)
  Object.assign(fork, { driver: Object.create(driver, { nativeInsertMany: { value: nativeInsertMany } }) as object })
  return fork.fork(OWN_FORK)
}

async function insertNumbered(driver: ISqlDriver, entityName: unknown, data: TRow[], options?: object): Promise<IInsertResult> {
  if (data.length < 2) {
    return driver.nativeInsertMany(entityName, data, options)
  }
  const copies = data.map((row) => ({ ...row }))
  try {
    return (await driver.nativeInsertMany.call(numbering(driver, data.length), entityName, copies, options)) as IInsertResult
  } catch (error) {
    if (error !== NOT_NUMBERED) {
      throw error
    }
    return insertOneByOne(driver, entityName, data, options)
  }
}

function numbering(driver: ISqlDriver, count: number): ISqlDriver {
  let isInsert = true
  const execute = (statement: unknown, ...rest: TArguments): Promise<IInsertResult> => {
    const send = isInsert ? executeNumbered(driver, count, statement, rest) : driver.execute(statement, ...rest)
    isInsert = false
    return send
  }
  return Object.create(driver, { execute: { value: execute } }) as ISqlDriver
}

async function executeNumbered(driver: ISqlDriver, count: number, statement: unknown, rest: TArguments): Promise<IInsertResult> {
  const lookAtTable = (table: string): Promise<TDefaultIsNull> => defaultsOf(driver, table, rest[2])
  const merges = isRaw(statement) ? await numberedInserts(statement, count, lookAtTable) : undefined
  if (!merges) {
    throw NOT_NUMBERED
  }
  const rows: TRow[] = []
  let affectedRows = 0
  for (const merge of merges) {
    const result = await driver.execute(merge, ...rest).catch(async (error: unknown) => {
      throw merge === merges[0] && (await refusesOnlyMerge(driver, error, rest[2])) ? NOT_NUMBERED : error
    })
    affectedRows += result.affectedRows
    for (const { [ROW_NUMBER]: number, ...row } of result.rows ?? []) {
      rows[number as number] = row
    }
  }
  return { affectedRows, row: rows[0], rows }
}

async function defaultsOf(driver: ISqlDriver, table: string, transaction: unknown): Promise<TDefaultIsNull> {
  const columns = await driver.execute<IColumn[]>(raw(COLUMNS_OF_TABLE, [table, table]), [], 'all', transaction)
  const find = columnFinder(columns)
  return (column) => find(column.slice(1, -1))?.default_is_null === 1
}

async function refusesOnlyMerge(driver: ISqlDriver, error: unknown, transaction: unknown): Promise<boolean> {
  if (!MERGE_REFUSED.has((error as { number: number }).number)) {
    return false
  }
  const [{ trancount }] = await driver.execute<{ trancount: number }[]>(raw('select @@trancount as trancount'), [], 'all', transaction)
  return trancount > 0
}

async function insertOneByOne(driver: ISqlDriver, entityName: unknown, data: TRow[], options?: object): Promise<IInsertResult> {
  const results: IInsertResult[] = []
  for (const row of data) {
    results.push(await driver.nativeInsertMany(entityName, [row], { ...options }))
  }
  const rows = results.map(({ row }) => row ?? {})
  return { ...results[0], affectedRows: data.length, rows, insertedIds: results.map(({ insertedIds }) => insertedIds?.[0]) }
}
