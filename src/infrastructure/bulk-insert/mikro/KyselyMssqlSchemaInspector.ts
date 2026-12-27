import { CompiledQuery, type Kysely } from 'kysely'

import { IMssqlColumnDescriptor, IMssqlSchemaInspector } from '../knex/mssql/MssqlSchemaInspector'
import { describeMssqlColumns, existingColumns, IMssqlColumnRow, mssqlColumnsSql } from '../shared/mssqlColumns'

/**
 * `MssqlSchemaInspector` over Kysely instead of knex. The Mikro-side
 * `MssqlBulkLoadBulkInsertStrategy` uses it to discover tedious-compatible
 * column types and identity/computed flags at runtime.
 */
export class KyselyMssqlSchemaInspector implements IMssqlSchemaInspector {
  public constructor(private readonly kysely: Kysely<any>) {}

  public async inspect(table: string): Promise<IMssqlColumnDescriptor[]> {
    return describeMssqlColumns(await readMssqlColumns(this.kysely, table))
  }
}

export async function readMssqlColumns(kysely: Kysely<any>, table: string): Promise<IMssqlColumnRow[]> {
  const { rows } = await kysely.executeQuery<IMssqlColumnRow>(CompiledQuery.raw(mssqlColumnsSql('@1'), [table]))
  return existingColumns(rows, table, 'KyselyMssqlSchemaInspector')
}
