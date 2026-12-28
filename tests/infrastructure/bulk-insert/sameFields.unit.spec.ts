import { describe, expect, it } from 'vitest'

import { assertSameFields } from '../../../src/infrastructure/bulk-insert/shared/sameFields'
import { TRow } from '../support/everyType'

function checked(rows: unknown[]): () => void {
  const check = assertSameFields()
  return () => rows.forEach((row) => check(row))
}

const many = Array.from({ length: 2500 }, () => ({ text: 'a' }))
const manyWithExtra = many.map((row) => ({ ...row, extra: 'x' }))

describe('assertSameFields()', () => {
  it.each<[string, TRow[], string]>([
    ['a field less', [{ text: 'a', extra: 'x' }, { text: 'b' }], 'Row 2 of bulkInsert() has no field "extra", which the first row has'],
    [
      'a field more',
      [{ text: 'a' }, { text: 'b', extra: 'secret' }],
      'Row 2 of bulkInsert() has the field "extra", which the first row does not have',
    ],
    ['a field less in the last of many rows', [...manyWithExtra, { text: 'last' }], 'Row 2501 of bulkInsert() has no field "extra"'],
    ['a field more in the last of many rows', [...many, { text: 'last', extra: 'secret' }], 'Row 2501 of bulkInsert() has the field "extra"'],
    [
      'as many fields, but one with another name',
      [
        { text: 'a', extra: 'x' },
        { extra: 'y', text: 'b' },
        { text: 'c', other: 'secret' },
      ],
      'Row 3 of bulkInsert() has no field "extra"',
    ],
    ['a field more without a value', [{ text: 'a' }, { text: 'b', extra: undefined }], 'Row 2 of bulkInsert() has the field "extra"'],
  ])('refuses %s, and names the row and the field, not the value', (_name, rows, message) => {
    const seen: { error?: Error } = {}
    try {
      checked(rows)()
    } catch (error) {
      seen.error = error as Error
    }

    expect(seen.error).toMatchObject({ code: 'ERR_BULK_INSERT_FIELDS' })
    expect(seen.error?.message).toContain(message)
    expect(seen.error?.message).toContain('Give every row the same fields, with null where there is no value')
    expect(seen.error?.message).not.toContain('secret')
  })

  it('takes the same fields in another order', () => {
    expect(
      checked([
        { text: 'a', extra: 'x' },
        { extra: undefined, text: 'b' },
      ])
    ).not.toThrow()
  })

  it.each([
    ['the first row', [undefined, { text: 'b' }], 'Row 1 of bulkInsert() is missing'],
    ['a later row', [{ text: 'a' }, null], 'Row 2 of bulkInsert() is missing'],
  ])('refuses %s when the mapper gave nothing for it', (_name, rows, message) => {
    expect(checked(rows)).toThrow(message)
  })
})
