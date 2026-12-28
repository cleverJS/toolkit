// The observer: one connection of its own beside the load. It makes the tables, reads them, looks at the sessions
// of the load on the server, and ends some of them.
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const require = createRequire(import.meta.url)

export type TLibrary = 'mikro' | 'knex'
export type TDatabase = 'postgresql' | 'mssql'

/** The run could not start or go on, so it says nothing about the toolkit. */
export class CannotRunError extends Error {}

export interface IAddress {
  host: string
  port: number
  user: string
  password: string
  name: string
}

export interface ISavedRow {
  id: number
  op: string
  seq: number
  num: number
  val: string
}

export interface ICounter {
  id: number
  value: number
}

export interface IObserver {
  /** The loads with this library that run on this database now, this one included. */
  countLoads(): Promise<number>
  createTables(): Promise<void>
  dropTables(): Promise<void>
  savedRows(): Promise<ISavedRow[]>
  counters(): Promise<ICounter[]>
  emptyTheRows(): Promise<void>
  /** The sessions of the pool. A session is dirty when it has a transaction, a lock, a request or a level of its own. */
  sessions(): Promise<{ count: number; dirty: string[] }>
  /** Ends one session of the pool. The result is false when there is none. */
  endOneSession(index: number): Promise<boolean>
  endAllSessions(): Promise<void>
  close(): Promise<void>
}

/** `rows` belongs to the ledger. `plain` takes the rows of plain Knex code, which nobody compares. */
export type TTable = 'rows' | 'plain' | 'unique' | 'counter' | 'fixed'

const TABLES: TTable[] = ['rows', 'plain', 'unique', 'counter', 'fixed']

/** Each library has tables of its own, so both can run on one database at the same time. */
export const tableOf = (table: TTable, library: TLibrary): string => `toolkit_load_${library}_${table}`
export const appNameOf = (library: TLibrary): string => `toolkit-load-${library}`

export const FIXED_ROWS = 4000
export const fixedValue = (id: number): string => `fixed ${id} ${'z'.repeat(id % 23)}`

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1']

export function addressOf(database: TDatabase): IAddress {
  const prefix = database === 'mssql' ? 'MSSQL' : 'POSTGRES'
  const setting = (name: string): string => {
    const value = process.env[`${prefix}_${name}`]
    if (!value) throw new CannotRunError(`${prefix}_${name} is not set, see .env.test`)
    return value
  }
  const host = setting('HOST')
  if (!LOCAL_HOSTS.includes(host)) {
    throw new CannotRunError(`This program ends sessions, so it works only with a server on this machine, not with "${host}"`)
  }
  return { host, port: Number(setting('PORT')), user: setting('USER'), password: setting('PASSWORD'), name: setting('DB') }
}

export async function openObserver(database: TDatabase, library: TLibrary): Promise<IObserver> {
  const address = addressOf(database)
  const opening = database === 'mssql' ? observeSqlServer(address, library) : observePostgres(address, library)
  const observer = await opening.catch((error) => {
    throw new CannotRunError(`No connection to ${database} at ${address.host}:${address.port}: ${error?.message || error?.code || error}`)
  })
  // Before anything else: a second load would drop the tables of the first one, and end its sessions.
  if ((await observer.countLoads()) > 1) {
    await observer.close()
    throw new CannotRunError(`Another load with ${library} runs on this database`)
  }
  return observer
}

interface IConnection {
  read(sql: string): Promise<any[]>
  close(): Promise<void>
}

/** What both databases have in common. The statements that differ come from the caller. */
function observe(
  library: TLibrary,
  { read, close }: IConnection,
  own: {
    createTables: string[]
    countLoads: string
    sessions: string
    isDirty: (session: any) => boolean
    endOneSession: (index: number) => string
  }
): IObserver {
  const run = async (statements: string[]): Promise<void> => {
    for (const statement of statements) await read(statement)
  }
  const dropTables = (): Promise<void> => run(TABLES.map((table) => `drop table if exists ${tableOf(table, library)}`))
  const endOneSession = async (index: number): Promise<boolean> => {
    // The session can end by itself between the question and the answer.
    const [session] = await read(own.endOneSession(index)).catch(() => [])
    return Boolean(session?.ended)
  }
  return {
    countLoads: async () => Number((await read(own.countLoads))[0].loads),
    createTables: async () => {
      await dropTables()
      await run(own.createTables)
    },
    dropTables,
    savedRows: () => read(`select id, op, seq, num, val from ${tableOf('rows', library)}`),
    counters: () => read(`select id, value from ${tableOf('counter', library)} order by id`),
    emptyTheRows: () => run([`truncate table ${tableOf('rows', library)}`, `truncate table ${tableOf('plain', library)}`]),
    sessions: async () => {
      const sessions = await read(own.sessions)
      return { count: sessions.length, dirty: sessions.filter(own.isDirty).map((session) => JSON.stringify(session)) }
    },
    endOneSession,
    endAllSessions: async () => {
      while (await endOneSession(0)) await sleep(30)
    },
    close,
  }
}

async function observePostgres({ name, ...address }: IAddress, library: TLibrary): Promise<IObserver> {
  const { Client } = require('pg')
  const appName = appNameOf(library)
  const client = new Client({ ...address, database: name, application_name: `${appName}-observer` })
  await client.connect()
  const read = async (sql: string): Promise<any[]> => (await client.query(sql)).rows
  await read(`set lock_timeout = '8s'`)

  const rowTable = (table: TTable): string =>
    `create table ${tableOf(table, library)}
      (id serial primary key, op varchar(40) not null, seq int not null, num int not null, val varchar(60) not null)`
  const [unique, counter, fixed] = [tableOf('unique', library), tableOf('counter', library), tableOf('fixed', library)]
  const ofTheLoad = `datname = current_database() and application_name = '${appName}'`
  return observe(
    library,
    { read, close: () => client.end() },
    {
      createTables: [
        rowTable('rows'),
        rowTable('plain'),
        `create index on ${tableOf('rows', library)} (op)`,
        `create table ${unique} (id serial primary key, code varchar(20) not null unique)`,
        `insert into ${unique} (code) values ('taken')`,
        `create table ${counter} (id int primary key, value int not null)`,
        `insert into ${counter} values (1, 0), (2, 0)`,
        `create table ${fixed} (id int primary key, val varchar(60) not null)`,
        `insert into ${fixed} select n, 'fixed ' || n || ' ' || repeat('z', n % 23) from generate_series(1, ${FIXED_ROWS}) n`,
      ],
      countLoads: `select count(*) as loads from pg_stat_activity
        where datname = current_database() and application_name = '${appName}-observer'`,
      sessions: `select state, wait_event_type, wait_event, backend_xid::text as xid,
          (select count(*)::int from pg_locks l where l.pid = a.pid) as locks, left(query, 120) as query
        from pg_stat_activity a where ${ofTheLoad}`,
      isDirty: ({ state, xid, locks }) => state !== 'idle' || xid !== null || locks > 0,
      endOneSession: (index) => `select pg_terminate_backend(pid) as ended from (
          select pid, row_number() over (order by pid) - 1 as place, count(*) over () as total from pg_stat_activity where ${ofTheLoad}
        ) one where place = ${index} % total`,
    }
  )
}

async function observeSqlServer({ host, port, user, password, name }: IAddress, library: TLibrary): Promise<IObserver> {
  const { Connection, Request } = require('tedious')
  const appName = appNameOf(library)
  const connection = new Connection({
    server: host,
    authentication: { type: 'default', options: { userName: user, password } },
    options: { port, database: name, trustServerCertificate: true, encrypt: false, requestTimeout: 60_000, appName: `${appName}-observer` },
  })
  await new Promise<void>((resolve, reject) => connection.connect((error: any) => (error ? reject(error) : resolve())))

  // tedious takes one request at a time.
  let last: Promise<unknown> = Promise.resolve()
  const read = (sql: string): Promise<any[]> => {
    const answer = last.then(
      () =>
        new Promise<any[]>((resolve, reject) => {
          const rows: any[] = []
          const request = new Request(sql, (error: any) => (error ? reject(error) : resolve(rows)))
          request.on('row', (columns: any[]) => rows.push(Object.fromEntries(columns.map(({ metadata, value }) => [metadata.colName, value]))))
          connection.execSqlBatch(request)
        })
    )
    last = answer.catch(() => undefined)
    return answer
  }
  await read('set lock_timeout 8000')

  const rowTable = (table: TTable): string[] => [
    `create table ${tableOf(table, library)}
      (id int identity primary key nonclustered, op nvarchar(40) not null, seq int not null, num int not null, val nvarchar(60) not null)`,
    // Stored by the text, so "v10" stands before "v2". The ids of insertMany() then come back in another order than its items,
    // and only a right assignment gives each item its own.
    `create clustered index by_op on ${tableOf(table, library)} (op, val)`,
  ]
  const [unique, counter, fixed] = [tableOf('unique', library), tableOf('counter', library), tableOf('fixed', library)]
  const ofTheLoad = `s.database_id = db_id() and s.program_name = '${appName}'`
  const observer = observe(
    library,
    {
      read,
      close: async () => {
        await last
        connection.close()
      },
    },
    {
      createTables: [
        ...rowTable('rows'),
        ...rowTable('plain'),
        `create table ${unique} (id int identity primary key, code nvarchar(20) not null unique)`,
        `insert into ${unique} (code) values ('taken')`,
        `create table ${counter} (id int primary key, value int not null)`,
        `insert into ${counter} values (1, 0), (2, 0)`,
        `create table ${fixed} (id int primary key, val nvarchar(60) not null)`,
        `insert into ${fixed} select n, concat('fixed ', n, ' ', replicate('z', n % 23)) from
          (select top ${FIXED_ROWS} cast(row_number() over (order by (select null)) as int) as n from sys.all_objects a cross join sys.all_objects b) numbers`,
      ],
      countLoads: `select count(*) as loads from sys.dm_exec_sessions where database_id = db_id() and program_name = '${appName}-observer'`,
      sessions: `select s.status, s.open_transaction_count as open_transactions, s.transaction_isolation_level as isolation_level,
          (select count(*) from sys.dm_tran_session_transactions t where t.session_id = s.session_id) as transactions,
          (select count(*) from sys.dm_tran_locks l where l.request_session_id = s.session_id and l.resource_type <> 'DATABASE') as locks,
          r.command, r.wait_type, left(q.text, 120) as query
        from sys.dm_exec_sessions s left join sys.dm_exec_requests r on r.session_id = s.session_id outer apply sys.dm_exec_sql_text(r.sql_handle) q
        where ${ofTheLoad}`,
      isDirty: (session) =>
        session.open_transactions > 0 || session.transactions > 0 || session.locks > 0 || session.command !== null || session.isolation_level !== 2,
      endOneSession: (index) => `
        declare @total int = (select count(*) from sys.dm_exec_sessions s where ${ofTheLoad}), @one int, @kill varchar(40)
        if @total > 0
          select @one = s.session_id from sys.dm_exec_sessions s where ${ofTheLoad} order by s.session_id offset (${index} % @total) rows fetch next 1 rows only
        if @one is not null
        begin
          set @kill = concat('kill ', @one)
          exec (@kill)
        end
        select @one as ended`,
    }
  )
  return {
    ...observer,
    emptyTheRows: async () => {
      await observer.emptyTheRows()
      // MikroORM writes the values into its SQL, so every statement leaves a plan of its own in the memory of the server.
      await read('alter database scoped configuration clear procedure_cache')
    },
  }
}
