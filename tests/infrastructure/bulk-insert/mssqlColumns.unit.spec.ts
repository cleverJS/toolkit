import { describe, expect, it } from 'vitest'

import { quotedUnlessQuoted } from '../../../src/infrastructure/bulk-insert/shared/mssqlColumns'

describe('quotedUnlessQuoted()', () => {
  it.each([
    ['Foo', '[Foo]'],
    ['dbo.price-list', '[dbo].[price-list]'],
    ['a]b', '[a]]b]'],
    ['db..T', '[db]..[T]'],
    ['#temporary', '[#temporary]'],
  ])('%s becomes %s', (given, expected) => {
    expect(quotedUnlessQuoted(given)).toBe(expected)
  })

  it.each(['[price-list]', 'dbo.[a.b]', '[dbo] . [T]', '"a.b".c'])('%s stays as the caller wrote it', (name) => {
    expect(quotedUnlessQuoted(name)).toBe(name)
  })
})
