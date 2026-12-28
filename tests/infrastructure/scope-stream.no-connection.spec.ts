import { describe, expect, it } from 'vitest'

import { drain, rejectionOf, settledWithin } from './support/calls'
import { openTarget, targets, wayNames, ways } from './support/streamTargets'

const NOBODY_LISTENS = 1

describe.each(targets)('a stream that cannot get a connection, %s on %s', (library, database) => {
  it.each(wayNames)('%s fails with the reason and does not wait for ever', async (way) => {
    const target = await openTarget([library, database], { driver: { port: NOBODY_LISTENS }, acquireTimeoutMillis: 1000 })

    const error = await settledWithin(3000, rejectionOf((async () => drain(await ways[way](target)))()))

    expect(error.message).not.toMatch(/still waiting/)
    expect(String((error as { code?: unknown }).code) + error.message).toMatch(/ECONNREFUSED|ESOCKET|connect/i)
    await target.close()
  })
})
