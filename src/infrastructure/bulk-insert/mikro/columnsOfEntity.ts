import { EntityMetadata, EntityProperty, ReferenceKind, Utils } from '@mikro-orm/core'

import { refusedFields } from '../shared/sameFields'

type TRow = Record<string, unknown>

export function columnsOf({ kind, owner, object, embedded, fieldNames }: EntityProperty): string[] {
  const isCollection = kind === ReferenceKind.ONE_TO_MANY || kind === ReferenceKind.MANY_TO_MANY
  const isInverseSide = kind === ReferenceKind.ONE_TO_ONE && !owner
  const isInOtherColumns = kind === ReferenceKind.EMBEDDED ? !object : Boolean(embedded && object)
  return isCollection || isInverseSide || isInOtherColumns ? [] : (fieldNames ?? [])
}

export function fieldsToInsert({ props }: EntityMetadata): { columnOfField: Record<string, string>; toRow: (entity: TRow) => TRow } {
  const rank = (property: EntityProperty): number => columnsOf(property).length + Number(property.kind !== ReferenceKind.SCALAR)
  const plainFieldsLast = props.filter((property) => columnsOf(property).length > 0).sort((a, b) => rank(b) - rank(a))
  const fieldOfColumn = new Map(plainFieldsLast.map((property) => [columnsOf(property)[0], property.name]))
  const others = props
    .map((property) => ({ name: property.name, columns: columnsOf(property), field: fieldOfColumn.get(columnsOf(property)[0]) }))
    .filter(({ name, columns, field }) => name !== field || columns.length > 1)
  const withOneColumn = plainFieldsLast.filter((property) => columnsOf(property).length === 1)
  const plainFieldOf = new Map(withOneColumn.map((property) => [columnsOf(property)[0], property.name]))

  const plainFieldsDecide = (row: TRow, columns: string[], key: unknown): boolean => {
    const parts = columns.map((column) => row[plainFieldOf.get(column) ?? ''])
    const isKeyFromStream = key === parts[0]
    return !parts.includes(undefined) && (isKeyFromStream || !parts.includes(null))
  }

  const toRow = (entity: TRow | undefined): TRow => {
    const row = { ...entity }
    for (const { name, columns, field } of others.filter((other) => Object.hasOwn(row, other.name))) {
      const value = row[name]
      if (columns.length > 1 && !isEmpty(value) && !plainFieldsDecide(row, columns, value)) {
        throw refusedFields(
          `bulkInsert() cannot split the key of "${name}" into its columns`,
          'Give the plain fields of these columns, or use insertMany().'
        )
      }
      if (field === name) {
        continue
      }
      if (field) {
        const given = row[field]
        row[field] = given === undefined || (given === null && value !== undefined) ? value : given
      }
      if (field || isEmpty(value)) {
        delete row[name]
      }
    }
    return row
  }

  const ownNames = others.filter(({ field }) => !field).map(({ name }) => [name, name])
  return {
    columnOfField: Object.fromEntries([...ownNames, ...[...fieldOfColumn].map(([column, field]) => [field, column])]) as Record<string, string>,
    toRow: (entity) => (others.length > 0 && entity ? toRow(entity) : entity),
  }
}

function isEmpty(value: unknown): boolean {
  const items: unknown = Utils.isCollection(value) ? value.getItems(false) : value
  return items === undefined || items === null || (Array.isArray(items) && items.length === 0)
}
