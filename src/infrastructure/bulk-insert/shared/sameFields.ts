const SAME_FIELDS = 'Give every row the same fields, with null where there is no value.'

export function refusedFields(problem: string, advice = SAME_FIELDS): Error {
  return Object.assign(new Error(`${problem}. ${advice}`), { code: 'ERR_BULK_INSERT_FIELDS' })
}

export function assertSameFields(): (row: unknown) => void {
  let first: string[] = []
  let known = new Set<string>()
  let count = 0

  return (row) => {
    count += 1
    if (row === undefined || row === null) {
      throw new Error(`Row ${count} of bulkInsert() is missing: the mapper returned ${row} for it`)
    }
    const fields = Object.keys(row)
    if (count === 1) {
      first = fields
      known = new Set(fields)
      return
    }
    if (fields.length === first.length && fields.every((field, index) => field === first[index] || known.has(field))) {
      return
    }
    const missing = first.find((field) => !fields.includes(field))
    if (missing !== undefined) {
      throw refusedFields(`Row ${count} of bulkInsert() has no field "${missing}", which the first row has`)
    }
    const added = fields.find((field) => !known.has(field))
    throw refusedFields(`Row ${count} of bulkInsert() has the field "${added}", which the first row does not have`)
  }
}
