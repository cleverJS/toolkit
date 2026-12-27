import type { Knex } from 'knex'

import { describeMssqlColumns, existingColumns, IMssqlColumnRow, mssqlColumnsSql } from '../../shared/mssqlColumns'

import type { TediousDataType } from './sqlTypeMap'

/**
 * Mirrors tedious' (non-exported) `ColumnOptions` interface from
 * `lib/bulk-load.d.ts`. Declared structurally so the strategy compiles even
 * when tedious is absent at build time (it's an optional peer dependency).
 */
export interface ITediousColumnOptions {
  output?: boolean
  length?: number
  precision?: number
  scale?: number
  objName?: string
  nullable?: boolean
}

export interface IMssqlColumnDescriptor {
  name: string
  type: TediousDataType
  options: ITediousColumnOptions
  isIdentity: boolean
  isComputed: boolean
  hasDefault?: boolean
}

export interface IMssqlSchemaInspector {
  inspect(table: string): Promise<IMssqlColumnDescriptor[]>
}

/**
 * Discovers MSSQL column metadata at runtime from a single, schema-aware
 * `sys.columns` query (keyed by `OBJECT_ID`). The result is consumed by
 * `MssqlBulkInsertStrategy` to build tedious `BulkLoad.addColumn(...)` calls.
 *
 * A SINGLE query is deliberate (it replaces an earlier `Promise.all` of knex
 * `columnInfo()` + a `sys.columns` flags query) for two reasons:
 *   1. Correctness inside a transaction. The strategy may run the inspector on
 *      the transaction's single pinned connection; two concurrent requests on
 *      one tedious connection throw `EINVALIDSTATE` ("Requests can only be made
 *      in the LoggedIn state..."). One round-trip is always safe.
 *   2. Schema-awareness. knex `columnInfo()` defaults the schema to `dbo`, so it
 *      returned zero columns for tables in other schemas (e.g. `[onboarding].*`).
 *      `OBJECT_ID` resolves the (optionally schema-qualified) name correctly.
 *
 * Identity and computed columns are reported so the strategy can exclude them —
 * the server rejects BulkLoad writes to them unless `SET IDENTITY_INSERT ON` is
 * in scope, which BulkLoad's TDS path does not honor. `precision`/`scale` are
 * reported for `decimal`/`numeric` so DECIMAL(p,s) values keep their scale
 * (without them tedious defaults scale to 0 and truncates the fraction).
 */
export class MssqlSchemaInspector implements IMssqlSchemaInspector {
  public constructor(private readonly knex: Knex) {}

  public async inspect(table: string): Promise<IMssqlColumnDescriptor[]> {
    const raw = await this.knex.raw<IMssqlColumnRow[] | { rows?: IMssqlColumnRow[] } | undefined>(mssqlColumnsSql('?'), [table])
    // tedious/knex returns the recordset directly as an array; the `{ rows }`
    // branch keeps the inspector portable across knex versions / wrappers.
    const rows = Array.isArray(raw) ? raw : raw?.rows

    return describeMssqlColumns(existingColumns(rows ?? [], table, 'MssqlSchemaInspector'))
  }
}
