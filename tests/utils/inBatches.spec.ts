import { Readable } from 'stream'
import { describe, expect, it } from 'vitest'

import { inBatches } from '../../src/streams'
import { drain, firstRowOf, rejectionOf } from '../infrastructure/support/calls'

describe('inBatches', () => {
  it.each([
    [[], []],
    [[1], [[1]]],
    [[1, 2], [[1, 2]]],
    [
      [1, 2, 3],
      [[1, 2], [3]],
    ],
  ])('groups %j by two', async (rows, expected) => {
    expect(await drain(inBatches(Readable.from(rows), 2))).toEqual(expected)
  })

  it('destroys the stream when the reader stops early', async () => {
    const rows = Readable.from([1, 2, 3])

    expect(await firstRowOf(inBatches(rows, 2))).toEqual([1, 2])
    expect(rows.destroyed).toBe(true)
  })

  it('fails with the error of the rows and does not give the unfinished batch', async () => {
    const failure = new Error('query failed')
    async function* rows(): AsyncGenerator<number> {
      yield await Promise.resolve(1)
      throw failure
    }

    expect(await rejectionOf(inBatches(rows(), 2).next())).toBe(failure)
  })

  it.each([0, -1, 1.5, NaN])('refuses the size %s at the call', (size) => {
    expect(() => inBatches(Readable.from([]), size)).toThrow(`size must be a positive integer, got ${size}`)
  })
})
