import { PassThrough, Readable } from 'stream'

import { assertIdleMs, DEFAULT_IDLE_MS, destroyingOnFailure, peekAndReplayWithin, unlessEmpty } from '../../../utils/helpers/streams'
import { TransactionLevel } from '../../scope/TransactionLevel'
import type { IRowStreamOptions } from '../../stream/RowStream'

import { assertSameFields } from './sameFields'

export type TEntityStream<Entity> = PassThrough & AsyncIterable<Entity>

interface IInsertFrom<Row, Entity> {
  source: Readable & AsyncIterable<Row>
  level?: TransactionLevel
  toEntity: (row: Row) => Entity
  prepare: (first: Entity, entities: TEntityStream<Entity>) => () => Promise<number>
}

export async function insertFrom<Row, Entity>(
  { source, level, toEntity, prepare }: IInsertFrom<Row, Entity>,
  { idleMs = DEFAULT_IDLE_MS }: IRowStreamOptions = {}
): Promise<number> {
  const check = assertSameFields()
  const toCheckedEntity = (row: Row): Entity => {
    const entity = toEntity(row)
    check(entity)
    return entity
  }
  const insert = async (): Promise<number> => {
    assertIdleMs(idleMs)
    const reason = 'A usual cause is a source that waits for the connection the insert holds'
    const message = `The source of bulkInsert() gave no row for ${idleMs} ms, so the insert was stopped. ${reason}`
    const peeked = await unlessEmpty(peekAndReplayWithin(source, { idleMs, message }, toCheckedEntity))
    if (!peeked) {
      return 0
    }
    const { first, replayStream } = peeked
    return destroyingOnFailure(replayStream, async () => {
      const send = prepare(first, replayStream)
      await level?.ready()
      return TransactionLevel.reportingFailure(level, send)
    })
  }
  return destroyingOnFailure(source, () => (level ? level.runBulkInsert(insert) : insert()))
}
