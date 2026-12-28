// Watches the raw connections of `pg` and `tedious`, below the toolkit, MikroORM and Knex.
//
// It answers one question for the ledger: was the request that decides an operation sent, and what did the server
// answer? That request is the COMMIT, or the one write of a call outside a transaction. An operation is `unknown` only
// when the request was sent and no answer came. The caller's own error is no proof, because the toolkit makes it.
import { AsyncLocalStorage } from 'node:async_hooks'
import { errorMonitor } from 'node:events'

export type TAnswer = 'ok' | 'refused' | 'lost'

export interface IDecidingRequest {
  via: 'commit' | 'statement' | 'copy' | 'bulkload'
  isSent: boolean
  answer?: TAnswer
  error?: string
}

export interface IWatchedOp {
  readonly kind: string
  readonly name: string
  mustBeInTransaction: boolean
  deciding?: IDecidingRequest
  /** The connection of its transaction ended before the operation did. */
  hasLostConnection: boolean
}

export interface IWatcher {
  /** The operation whose name stands in a statement or in its values. */
  opOf(text: string): IWatchedOp | undefined
  violation(type: string, op: IWatchedOp | undefined, detail: string): void
  beforeDecidingRequest(localPort: number | undefined): void
}

export const currentOp = new AsyncLocalStorage<IWatchedOp>()

const NOT_SENT = /not queryable|state, not the|Client was closed/i
const LOST_CODES = new Set(['ECONNRESET', 'EPIPE', 'ESOCKET', 'ECONNCLOSED', 'ENOTOPEN', '57P01', '57P02', '57P03', '08000', '08003', '08006'])
const LOST_TEXT = new RegExp(
  [
    'connection (terminated|ended|lost|(was |is )?closed)',
    'socket hang up|ECONNRESET|EPIPE|read ECONN|write E',
    'kill state|premature close of the connection|connection to server was terminated|server closed the connection|ended unexpectedly',
  ].join('|'),
  'i'
)
/** From this class on SQL Server ends the session together with the error. */
const ENDS_THE_SESSION = 20

/** The error and everything inside it: causes, and the lists of an AggregateError. */
export function errorsIn(error: any, seen = new Set<any>()): any[] {
  if (error === null || error === undefined || seen.has(error)) return []
  seen.add(error)
  if (typeof error !== 'object') return [error]
  const lists = [error, error.errors].filter(Array.isArray).flat()
  return [error, ...[error.cause, error.originalError, error.previous, ...lists].flatMap((one) => errorsIn(one, seen))]
}

export function isLost(error: any): boolean {
  return errorsIn(error).some(
    (one) => LOST_CODES.has(one?.code) || (one?.class ?? 0) >= ENDS_THE_SESSION || LOST_TEXT.test(String(one?.message ?? one))
  )
}

export function textOf(error: any): string {
  const texts = errorsIn(error).map((one) => {
    const code = one?.number ? `#${one.number}` : one?.code ? `[${one.code}]` : ''
    return `${one?.name ?? typeof one}${code}: ${String(one?.message ?? one).slice(0, 220)}`
  })
  return texts.slice(0, 4).join(' <- ').replace(/\s+/g, ' ')
}

function answerOf(error: any): TAnswer {
  if (!error) return 'ok'
  const errors = errorsIn(error)
  if (errors.some((one) => one?.code === 'EINVALIDSTATE' || NOT_SENT.test(String(one?.message)))) return 'refused'
  // After a timeout or a cancel nobody knows whether the server had finished.
  const isStopped = errors.some((one) => one?.code === 'ETIMEOUT' || one?.code === 'ECANCEL')
  return isStopped || isLost(error) ? 'lost' : 'refused'
}

const BEGIN = /^\s*(begin|start\s+transaction)\b/i
const COMMIT = /^\s*commit\b/i
const ROLLBACK_ALL = /^\s*rollback(?!\s+to\b)/i
// "insert bulk" only opens a BulkLoad. Its rows decide, and `execBulkLoad` watches them.
const WRITE = /^\s*(set\s+\w+\s+\w+;?\s*)?(insert(?!\s+bulk\b)|update|delete|merge|with)\b/i

interface IWatchedRequest {
  sent(): void
  settled(error?: any): void
}

const NOT_WATCHED: IWatchedRequest = { sent: () => undefined, settled: () => undefined }

/** One connection, and the operations that have written in its open transaction. */
class WatchedConnection {
  readonly #watcher: IWatcher
  readonly #localPort: () => number | undefined
  readonly #inTransaction: () => boolean
  #members = new Set<IWatchedOp>()
  #rolledBack = new Set<IWatchedOp>()
  #hasEnded = false

  constructor(watcher: IWatcher, localPort: () => number | undefined, inTransaction: () => boolean) {
    this.#watcher = watcher
    this.#localPort = localPort
    this.#inTransaction = inTransaction
  }

  begin(): void {
    this.#members.clear()
    this.#rolledBack.clear()
  }

  rollback(): void {
    this.#rolledBack = new Set(this.#members)
    this.#members.clear()
  }

  /** The server has ended the session, or the connection is closed. A write that is still sent on it does nothing. */
  ended(user?: IWatchedOp): void {
    this.#hasEnded = true
    for (const op of [...this.#members, ...this.#rolledBack, user]) if (op) op.hasLostConnection = true
  }

  /** The result takes the answer to the COMMIT. */
  commit(): (error?: any) => void {
    const requests = [...this.#members].map((op) => this.#decide(op, 'commit'))
    this.#members.clear()
    for (const { sent } of requests) sent()
    return (error) => requests.forEach(({ settled }) => settled(error))
  }

  /** The caller tells when the request is `sent`: rows of COPY and BulkLoad flow for a while before they decide. */
  write(op: IWatchedOp | undefined, via: IDecidingRequest['via'], text: string): IWatchedRequest {
    if (!op || this.#hasEnded) return NOT_WATCHED
    if (this.#inTransaction()) {
      this.#members.add(op)
      return NOT_WATCHED
    }
    if (op.mustBeInTransaction) this.#watcher.violation('write-outside-transaction', op, text.slice(0, 160))
    return this.#decide(op, via)
  }

  #decide(op: IWatchedOp, via: IDecidingRequest['via']): IWatchedRequest {
    const request: IDecidingRequest = { via, isSent: false }
    op.deciding = request
    return {
      sent: () => {
        request.isSent = true
        this.#watcher.beforeDecidingRequest(this.#localPort())
      },
      settled: (error) => {
        if (request.answer) return
        request.answer = answerOf(error)
        request.error = error ? textOf(error) : undefined
      },
    }
  }
}

/** The text values among the first ones: the name of the operation is one of them. */
function sampleOf(values: unknown): string {
  if (!Array.isArray(values)) return ''
  return values
    .slice(0, 12)
    .filter((value) => typeof value === 'string')
    .join(' ')
}

export function watchPostgres(client: any, watcher: IWatcher): void {
  if (client.isWatched) return
  client.isWatched = true
  let inTransaction = false
  const connection = new WatchedConnection(
    watcher,
    () => client.connection?.stream?.localPort,
    () => inTransaction
  )
  const send = client.query.bind(client)
  client.once('end', () => connection.ended())

  /** The result takes the answer of the server. */
  const watchStatement = (text: string, values: unknown): ((error?: any, result?: any) => void) => {
    if (BEGIN.test(text)) {
      inTransaction = true
      connection.begin()
    } else if (COMMIT.test(text)) {
      const settled = connection.commit()
      inTransaction = false
      return (error, result) => settled(result?.command === 'ROLLBACK' ? new Error('COMMIT was answered with ROLLBACK') : error)
    } else if (ROLLBACK_ALL.test(text)) {
      connection.rollback()
      inTransaction = false
    } else if (WRITE.test(text)) {
      const op = watcher.opOf(`${text.slice(0, 2000)} ${sampleOf(values)}`) ?? currentOp.getStore()
      const { sent, settled } = connection.write(op, 'statement', text)
      sent()
      return settled
    }
    return () => undefined
  }

  const watchCopy = (copy: any): void => {
    const { sent, settled } = connection.write(currentOp.getStore(), 'copy', String(copy.text))
    const finish = copy._final.bind(copy)
    copy._final = (done: any) => {
      sent()
      finish(done)
    }
    copy.once('finish', () => settled())
    copy.once(errorMonitor, settled)
  }

  client.query = (...args: any[]): any => {
    const [first] = args
    if (typeof first?.submit === 'function') {
      if (/^\s*copy\b/i.test(String(first.text))) watchCopy(first)
      return send(...args)
    }
    const settled = watchStatement(typeof first === 'string' ? first : String(first?.text), Array.isArray(args[1]) ? args[1] : first?.values)
    const callback = args.at(-1)
    if (typeof callback === 'function') {
      return send(...args.slice(0, -1), (error: any, result: any) => {
        settled(error, result)
        callback(error, result)
      })
    }
    const answer = send(...args)
    answer.then(
      (result: any) => settled(undefined, result),
      (error: any) => settled(error)
    )
    return answer
  }
}

/** The numbers that tedious uses. */
const ISOLATION_LEVELS = ['no change', 'read uncommitted', 'read committed', 'repeatable read', 'serializable', 'snapshot']
const READ_COMMITTED = 2

export function watchTedious(connection: any, watcher: IWatcher): void {
  if (connection.isWatched) return
  connection.isWatched = true
  const watched = new WatchedConnection(
    watcher,
    () => connection.socket?.localPort,
    () => connection.inTransaction === true
  )
  let user: IWatchedOp | undefined
  connection.once('end', () => watched.ended())
  connection.on('errorMessage', (message: any) => {
    // The driver reports the end of the connection only a moment later, when the caller may have its error already.
    if (message.class >= ENDS_THE_SESSION) watched.ended(user)
  })
  const checkIsolationLevel = watchIsolationLevel(connection, watcher)

  for (const name of ['execSql', 'execSqlBatch']) {
    const send = connection[name].bind(connection)
    connection[name] = (request: any): void => {
      const text = String(request.sqlTextOrProcedure ?? '')
      // Knex may send a request from its waiting list while another operation runs, see nameTheMakerOfEachRequest().
      user = 'madeBy' in request ? request.madeBy : currentOp.getStore()
      checkIsolationLevel(text, user)
      if (WRITE.test(text)) {
        const values = request.parameters?.slice(0, 12).map(({ value }: any) => value)
        const { sent, settled } = watched.write(watcher.opOf(`${text.slice(0, 2000)} ${sampleOf(values)}`) ?? user, 'statement', text)
        const callback = request.userCallback
        request.userCallback = function (error: any, ...rest: any[]) {
          settled(error)
          return callback.call(this, error, ...rest)
        }
        sent()
      }
      send(request)
    }
  }

  const { beginTransaction, commitTransaction, rollbackTransaction, newBulkLoad, execBulkLoad } = connection
  connection.beginTransaction = (...args: any[]) => {
    user = currentOp.getStore()
    watched.begin()
    return beginTransaction.apply(connection, args)
  }
  connection.commitTransaction = (callback: any, ...rest: any[]) => {
    const settled = watched.commit()
    const onAnswer = (error: any, ...answer: any[]): void => {
      settled(error)
      callback(error, ...answer)
    }
    return commitTransaction.call(connection, onAnswer, ...rest)
  }
  connection.rollbackTransaction = (callback: any, savepoint?: string) => {
    if (!savepoint) watched.rollback()
    return rollbackTransaction.call(connection, callback, savepoint)
  }
  connection.newBulkLoad = (table: string, options: any, callback: any) => {
    const onAnswer = (error: any, ...answer: any[]): void => {
      load.watchedRequest?.settled(error)
      callback(error, ...answer)
    }
    const load = newBulkLoad.call(connection, table, options, onAnswer)
    return load
  }
  connection.execBulkLoad = (load: any, rows: any) => {
    load.watchedRequest = watched.write(currentOp.getStore(), 'bulkload', 'BulkLoad')
    rows.once('end', load.watchedRequest.sent)
    return execBulkLoad.call(connection, load, rows)
  }
}

/** A transaction with a level of its own must not leave that level on the connection for the next user of the pool. */
function watchIsolationLevel(connection: any, watcher: IWatcher): (text: string, user: IWatchedOp | undefined) => void {
  let level = READ_COMMITTED
  let setBy: IWatchedOp | undefined
  const { beginTransaction } = connection
  connection.beginTransaction = (...args: any[]) => {
    level = args[2] || READ_COMMITTED
    setBy = currentOp.getStore()
    return beginTransaction.apply(connection, args)
  }
  return (text, user) => {
    const newLevel = /^\s*set transaction isolation level ([a-z ]+)/i.exec(text)?.[1].trim().toLowerCase()
    if (newLevel) {
      level = ISOLATION_LEVELS.indexOf(newLevel)
      return
    }
    const isQuestionAboutTheLevel = text.includes('dm_exec_sessions')
    if (level === READ_COMMITTED || connection.inTransaction === true || isQuestionAboutTheLevel) return
    // When the server ends a transaction, its own operation can still send a statement. Nobody else has the connection then.
    if (user === setBy) return
    const detail = `"${ISOLATION_LEVELS[level]}" of ${setBy?.kind} ${setBy?.name}, met by: ${text.slice(0, 120)}`
    watcher.violation('isolation-level-left-on-the-connection', user, detail)
    level = READ_COMMITTED
  }
}
