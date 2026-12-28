import type { Knex } from 'knex'

export function knexDialectOf(connection: Knex): string {
  return String((connection.client as { dialect?: unknown } | undefined)?.dialect)
}
