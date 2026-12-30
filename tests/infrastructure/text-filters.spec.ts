import { Condition, ConditionBuilder, escapeLikeValue } from '@cleverjs/condition-builder'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { drain } from './support/calls'
import { ICodeRow, ISide, ISideKind, knexSide, mikroSide } from './support/repositorySides'
import { databases } from './support/streamTargets'

const CODES = ['A_B', 'AxB', 'a[c', 'abc', '50%', '500']

const containing = (text: string): string => `%${escapeLikeValue(text)}%`
const codeWhere = (operator: 'ilike' | 'notIlike', text: string): Condition =>
  ConditionBuilder.create<ICodeRow>().where('code')[operator](containing(text)).build()

const filters: [string, Condition, string[]][] = [
  ['$ilike ignores upper and lower case', codeWhere('ilike', 'ABC'), ['abc']],
  ['$ilike takes an escaped _ as a character', codeWhere('ilike', 'a_b'), ['A_B']],
  ['$ilike takes an escaped % as a character', codeWhere('ilike', '0%'), ['50%']],
  ['$ilike takes an escaped [ as a character', codeWhere('ilike', 'A[C'), ['a[c']],
  ['$notilike gives the other rows', codeWhere('notIlike', 'a_b'), ['50%', '500', 'AxB', 'a[c', 'abc']],
]

const sides: [string, ISideKind][] = [
  ['KnexRepository', knexSide],
  ['MikroRepository', mikroSide],
]

const codesOf = (rows: ICodeRow[]): string[] => rows.map(({ code }) => code).sort()

describe.each(databases)('a filter for text gives the same rows on %s', (database) => {
  describe.each(sides)('%s', (_name, kind) => {
    let dropTable: () => Promise<void>
    let side: ISide

    beforeAll(async () => {
      ;({ dropTable } = await kind.createTable(
        database,
        CODES.map((code) => ({ code }))
      ))
      side = await kind.connect(database, 1)
    })

    afterAll(async () => {
      await side.close()
      await dropTable()
    })

    it.each(filters)('%s', async (_filter, condition, expected) => {
      expect(codesOf(await side.items.findAll({ condition }))).toEqual([...expected].sort())
      expect(codesOf((await drain(side.items.stream<ICodeRow>({ condition }))) as ICodeRow[])).toEqual([...expected].sort())
      expect(await side.items.count(condition)).toBe(expected.length)
    })
  })
})
