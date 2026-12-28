import { Connection } from 'tedious'
import { expect, vi } from 'vitest'

import { caught, settledWithin } from './calls'
import { IKnexLedger } from './knexLedger'
import { firstColumnOf } from './tediousConnection'

const CLOSE_MS = 1500
const RUN_MS = 3000

function columnOfSessions(observer: Connection, column: string, program: string): Promise<unknown[]> {
  return firstColumnOf(observer, `select ${column} from sys.dm_exec_sessions where program_name = '${program}'`)
}

export async function endSessions(observer: Connection, program: string): Promise<void> {
  for (const session of await columnOfSessions(observer, 'session_id', program)) {
    await caught(firstColumnOf(observer, `kill ${session as number}`))
  }
}

export async function openTransactions(observer: Connection, program: string): Promise<number> {
  const counts = await columnOfSessions(observer, 'open_transaction_count', program)
  return counts.reduce<number>((sum, count) => sum + (count as number), 0)
}

export function runningRequestsSql(program: string): string {
  return `select r.session_id from sys.dm_exec_requests r join sys.dm_exec_sessions s on s.session_id = r.session_id
          where s.program_name = '${program}'`
}

export async function untilRuns(observer: Connection, program: string, ...commands: string[]): Promise<void> {
  const sql = `${runningRequestsSql(program)} and r.command in ('${commands.join("', '")}')`
  await vi.waitFor(async () => expect(await firstColumnOf(observer, sql)).toHaveLength(1), RUN_MS)
}

export function emptySharedQueueOfKnex({ db }: IKnexLedger): void {
  const { requestQueue } = db.client as { requestQueue?: unknown[] }
  requestQueue?.splice(0)
}

export async function savedCodesOnceClosed(observer: Connection, ledger: IKnexLedger, program: string): Promise<unknown[]> {
  await caught(settledWithin(CLOSE_MS, ledger.db.destroy()))
  await endSessions(observer, program)
  return firstColumnOf(observer, "select code from kro_items where code <> 'dup' order by id")
}
