import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { forEachRow, settledWithin, sleep } from './support/calls'
import {
  ANSWER_MS,
  answerOf,
  ANSWERS,
  createStreamTables,
  dropStreamTables,
  IServer,
  IStreamTarget,
  openServer,
  openTarget,
  ROWS,
  targets,
  TRows,
  wayNames,
  ways,
} from './support/streamTargets'

const TEST_MS = 30_000

describe.each(targets)('the session of a stream is lost, %s on %s, pool of one', (library, database) => {
  let server: IServer
  let target: IStreamTarget

  beforeAll(async () => {
    server = await openServer(database)
    await createStreamTables(server, database)
  }, TEST_MS)

  afterEach(async () => {
    await target?.close()
  })

  afterAll(async () => {
    await dropStreamTables(server)
    await server.close()
  })

  async function readLosingSessionAt10(rows: TRows, restMs: number): Promise<{ read: number; error?: Error }> {
    let read = 0
    let lost: Promise<void> | undefined
    let connectionEnded: Promise<void> | undefined
    try {
      await forEachRow(rows, async () => {
        read += 1
        if (read === 10) {
          connectionEnded = new Promise((resolve) => target.connections[0].once('end', resolve))
          lost = server.endSessions(target.program)
          if (restMs > 0) {
            await lost
            await sleep(restMs)
          }
        }
        if (read % 100 === 0) {
          await sleep(1)
        }
      })
      return { read }
    } catch (error) {
      return { read, error: error as Error }
    } finally {
      await lost
      await connectionEnded
    }
  }

  const moments: [string, number][] = [
    ['while the reader rests', 300],
    ['while rows flow', 0],
  ]

  describe.each(wayNames)('%s', (way) => {
    describe.each(moments)('%s', (_moment, restMs) => {
      it.each([150, 900, 2500, ROWS])(
        '%i rows: the reader gets an error or every row, and the next query answers',
        async (last) => {
          target = await openTarget([library, database])

          const { read, error } = await settledWithin(15_000, readLosingSessionAt10(await ways[way](target, { last }), restMs))

          if (error) {
            expect(error).toBeInstanceOf(Error)
          } else {
            expect(read).toBe(last)
            expect(last).toBeLessThan(ROWS)
          }
          expect(await answerOf(target, server)).toEqual(ANSWERS)
        },
        TEST_MS
      )
    })

    it(
      'another query waits for the connection when the session is lost: it runs on a new one',
      async () => {
        target = await openTarget([library, database])
        const rows = await ways[way](target)
        await vi.waitFor(() => expect(rows.readableLength).toBeGreaterThan(0))
        const waiting = target.execute('select 1 as one')

        const { error } = await settledWithin(15_000, readLosingSessionAt10(rows, 300))

        expect(error).toBeInstanceOf(Error)
        expect(await settledWithin(ANSWER_MS, waiting)).toEqual([{ one: 1 }])
        expect(target.connections).toHaveLength(2)
      },
      TEST_MS
    )
  })
})
