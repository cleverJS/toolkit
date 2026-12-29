import { assertPositiveInteger } from './streams'

export function inBatches<T>(rows: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  assertPositiveInteger('size', size)
  return batchesOf(rows, size)
}

async function* batchesOf<T>(rows: AsyncIterable<T>, size: number): AsyncGenerator<T[]> {
  let batch: T[] = []
  for await (const row of rows) {
    batch.push(row)
    if (batch.length === size) {
      yield batch
      batch = []
    }
  }
  if (batch.length > 0) {
    yield batch
  }
}
