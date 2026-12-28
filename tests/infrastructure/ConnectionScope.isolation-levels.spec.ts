import { afterEach, describe, expect, it } from 'vitest'

import { IStreamTarget, openTarget, targets } from './support/streamTargets'

const levels = ['read uncommitted', 'read committed', 'repeatable read', 'serializable'] as const

const askFor = {
  postgresql: "select current_setting('transaction_isolation') as level",
  mssql: `select case transaction_isolation_level when 1 then 'read uncommitted' when 2 then 'read committed'
    when 3 then 'repeatable read' when 4 then 'serializable' end as level from sys.dm_exec_sessions where session_id = @@spid`,
}

describe.each(targets)('the isolation level of scope.transaction(), %s on %s', (library, database) => {
  let target: IStreamTarget

  afterEach(() => target.close())

  it.each(levels)('%s is the level the server uses', async (isolationLevel) => {
    target = await openTarget([library, database])

    const [row] = await target.scope.transaction(() => target.execute(askFor[database]), { isolationLevel })

    expect(row.level).toBe(isolationLevel)
  })
})
