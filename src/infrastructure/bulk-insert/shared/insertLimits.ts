interface IInsertLimits {
  parameters: number
  rows?: number
}

const POSTGRES_LIMITS: IInsertLimits = { parameters: 65_535 }
const MYSQL_LIMITS: IInsertLimits = { parameters: 65_535 }
const KNEX_SQLITE_LIMITS: IInsertLimits = { parameters: 999, rows: 500 }
const DEFAULT_LIMITS: IInsertLimits = { parameters: 999 }

export const DEFAULT_BATCH_SIZE = 1000
export const MSSQL_LIMITS = { parameters: 2098, rows: 1000 }
const FASTEST_ON_MSSQL: IInsertLimits = { parameters: 500 }

const LIMITS_BY_DIALECT = new Map<string, IInsertLimits>([
  ['postgres', POSTGRES_LIMITS],
  ['postgresql', POSTGRES_LIMITS],
  ['cockroachdb', POSTGRES_LIMITS],
  ['redshift', POSTGRES_LIMITS],
  ['mysql', MYSQL_LIMITS],
  ['mssql', FASTEST_ON_MSSQL],
  ['sqlite3', KNEX_SQLITE_LIMITS],
])

export function maxRowsPerInsert(dialect: string, columns: number): number {
  const { parameters, rows = Infinity } = limitsOf(dialect)
  return Math.max(1, Math.min(rows, Math.floor(parameters / Math.max(1, columns))))
}

export function fitsOneInsert(dialect: string, rows: number, parameters: number): boolean {
  const most: IInsertLimits = dialect === 'mssql' ? MSSQL_LIMITS : limitsOf(dialect)
  return rows <= (most.rows ?? Infinity) && parameters <= most.parameters
}

export function assertBatchSize(batchSize: number, owner = 'insertMany()'): void {
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`${owner}: batchSize must be a positive integer, got ${batchSize}`)
  }
}

function limitsOf(dialect: string): IInsertLimits {
  return LIMITS_BY_DIALECT.get(dialect) ?? DEFAULT_LIMITS
}
