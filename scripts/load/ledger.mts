// The ledger: what each operation should have left in the table, what its caller was told, and the comparison of both
// with the rows that are really there.
import { currentOp, errorsIn, type IDecidingRequest, isLost, type IWatchedOp, textOf } from './driver-watch.mts'
import type { ICounter, ISavedRow } from './observers.mts'
import type { IToolkit } from './sides.mts'

/**
 * `unknown`: the request that decides was sent and never answered, so the call may be saved or not. It must still be
 * all or nothing.
 */
export type TOutcome = 'open' | 'saved' | 'failed' | 'unknown'
/** How the operation ends when nothing disturbs it. */
export type TPlan = 'ok' | 'own error' | 'duplicate key' | 'rollback-only' | 'refused value'
/** The seq of each row and its num. */
export type TRows = Map<number, number>

/** An error that the load throws on purpose. */
export class PlannedError extends Error {}

export const numOf = (seq: number): number => seq * 3 + 1

/** One operation of the load. Its rows carry its name, so the ledger finds them again. */
export class Op implements IWatchedOp {
  readonly kind: string
  readonly name: string
  readonly n: number
  readonly startedAt = Date.now()
  mustBeInTransaction = false
  deciding?: IDecidingRequest
  hasLostConnection = false
  /** What it does now, for a report. */
  step = 'new'
  outcome: TOutcome = 'open'
  error?: string
  before: TRows = new Map()
  after: TRows = new Map()
  /** The id that the repository returned for the row with this seq. */
  readonly ids = new Map<number, number>()
  /** `bulkInsert()` in batches outside a transaction keeps the batches before a failed one. This is the size of one. */
  batch?: number

  constructor(n: number, seed: number, kind: string) {
    this.n = n
    this.kind = kind
    // The first digits spread the names over the index, so that range locks do not all meet at its end.
    this.name = `${String((n * 7919) % 1000).padStart(3, '0')}-s${seed}-${n}`
  }

  val(seq: number): string {
    return `v${seq} "é", '${this.n}'${seq % 7 === 0 ? '\n' : ''}${'x'.repeat(seq % 19)}`
  }

  row(seq: number, num = numOf(seq)): Omit<ISavedRow, 'id'> {
    return { op: this.name, seq, num, val: this.val(seq) }
  }

  rows(from: number, count: number): Omit<ISavedRow, 'id'>[] {
    return Array.from({ length: count }, (_value, index) => this.row(from + index))
  }

  /** The table must hold these rows when the operation is saved. */
  expectRows(from: number, count: number): void {
    for (let seq = from; seq < from + count; seq++) this.after.set(seq, numOf(seq))
  }
}

export interface IViolation {
  type: string
  op?: string
  detail: string
  second: number
}

export interface ILedgerOptions {
  seed: number
  deadlineMs: number
  toolkit: IToolkit
  /** When the load was last disturbed, or 0. */
  lastDisturbedAt: () => number
  /** Plain Knex code beside the load can break a connection or keep it. The protected calls may then fail, but not lose rows. */
  isBesidePlain: boolean
}

const CONNECTION_IS_CLOSED =
  /(connection of this transaction is closed|has ended this transaction), so this call was not sent|state, not the Final|not queryable/i
const BROKEN_BY_PLAIN_CODE = /KnexTimeoutError|in (the )?LoggedIn state/
/** How many violations of one type are written down in full. */
const DETAILS = 5

export class Ledger {
  readonly violations: IViolation[] = []
  readonly violationCounts = new Map<string, number>()
  readonly counts = new Map<string, number>()
  readonly outcomes = new Map<string, Record<Exclude<TOutcome, 'open'>, number>>()
  readonly pending = new Set<Op>()
  hasHang = false
  comparedRows = 0
  readonly #options: ILedgerOptions
  readonly #startedAt = Date.now()
  readonly #counterBase = new Map<number, number>()
  #ops = new Map<number, Op>()
  #next = 1

  constructor(options: ILedgerOptions) {
    this.#options = options
  }

  opOf(text: string): Op | undefined {
    const [, seed, n] = /\b\d{3}-s(\d+)-(\d+)\b/.exec(text) ?? []
    return Number(seed) === this.#options.seed ? this.#ops.get(Number(n)) : undefined
  }

  count(name: string, by = 1): void {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by)
  }

  violation(type: string, op: IWatchedOp | undefined, detail: string): void {
    const seen = (this.violationCounts.get(type) ?? 0) + 1
    this.violationCounts.set(type, seen)
    if (seen > DETAILS) return
    const second = Math.round((Date.now() - this.#startedAt) / 100) / 10
    this.violations.push({ type, op: op && `${op.kind} ${op.name}`, detail: detail.slice(0, 900), second })
  }

  /** A check inside an operation, such as "the transaction reads its own rows". */
  expect(isTrue: boolean, type: string, op: Op, detail: () => string): void {
    if (!isTrue) this.violation(type, op, detail())
  }

  open(kind: string): Op {
    const op = new Op(this.#next++, this.#options.seed, kind)
    this.#ops.set(op.n, op)
    return op
  }

  /** Makes the call that decides an operation, and writes down what its caller was told. */
  async attempt(op: Op, plan: TPlan, isInTransaction: boolean, call: () => Promise<unknown>, planned?: Error): Promise<TOutcome> {
    op.deciding = undefined
    op.hasLostConnection = false
    op.mustBeInTransaction = isInTransaction
    op.outcome = 'open'
    op.error = undefined
    this.pending.add(op)
    const deadline = setTimeout(() => {
      this.hasHang = true
      this.violation('hang', op, `no answer for ${this.#options.deadlineMs} ms at "${op.step}", plan "${plan}"`)
    }, this.#options.deadlineMs)
    try {
      await currentOp.run(op, call)
      op.outcome = 'saved'
      this.#judgeSuccess(op, plan)
    } catch (error) {
      op.outcome = wasNeverAnswered(op.deciding) ? 'unknown' : 'failed'
      op.error = textOf(error)
      this.#judgeError(op, plan, error, planned)
    }
    clearTimeout(deadline)
    this.pending.delete(op)
    const outcomes = this.outcomes.get(op.kind) ?? { saved: 0, failed: 0, unknown: 0 }
    outcomes[op.outcome] += 1
    this.outcomes.set(op.kind, outcomes)
    return op.outcome
  }

  /** An error that the disturbance or the other callers explain, or that the plan has foreseen. */
  isExplained(error: unknown, op: Op, plan: TPlan = 'ok', planned?: Error): boolean {
    const { toolkit } = this.#options
    if (this.#isLostConnection(error, op)) return true
    const all = errorsIn(error)
    if (plan === 'own error' && all.includes(planned)) return true
    if (plan === 'duplicate key' && toolkit.isUniqueViolation(error)) return true
    if (plan === 'rollback-only' && toolkit.isRolledBack(error)) return true
    if (plan === 'refused value' && all.some((one) => one?.code || one?.number)) return true
    if (this.#options.isBesidePlain && BROKEN_BY_PLAIN_CODE.test(textOf(error))) return true
    return toolkit.isDeadlock(error)
  }

  #isLostConnection(error: unknown, op: Op): boolean {
    const { isRolledBack } = this.#options.toolkit
    // The cause can be the caught error of a nested transaction, although the connection was lost. The driver has seen the end.
    if (isRolledBack(error) && op.hasLostConnection) return true
    const all = errorsIn(error)
    if (all.some((one) => one instanceof PlannedError)) return false
    // A TransactionRolledBackError only repeats that something failed before. Its cause says what.
    const reasons = all.filter((one) => all.length === 1 || !isRolledBack(one))
    return reasons.some((one) => isLost(one) || CONNECTION_IS_CLOSED.test(String(one?.message)))
  }

  #judgeSuccess(op: Op, plan: TPlan): void {
    if (plan !== 'ok') this.violation('success-instead-of-an-error', op, `plan "${plan}", at "${op.step}"`)
    const { deciding } = op
    if (!deciding || deciding.answer === 'ok') return
    this.violation('success-without-a-confirmed-commit', op, `${deciding.via} was answered: ${deciding.answer ?? 'not yet'} ${deciding.error ?? ''}`)
  }

  #judgeError(op: Op, plan: TPlan, error: unknown, planned?: Error): void {
    if (op.deciding?.answer === 'ok' && op.batch === undefined) {
      this.violation('error-after-a-confirmed-commit', op, `${op.deciding.via}: ${op.error}`)
    }
    if (!this.isExplained(error, op, plan, planned)) {
      this.violation('unexpected-error', op, `plan "${plan}", at "${op.step}": ${op.error}`)
    }
    const disturbedAt = this.#options.lastDisturbedAt()
    const isUndisturbed = !this.#options.isBesidePlain && (disturbedAt === 0 || op.startedAt - disturbedAt > 3000)
    if (isUndisturbed && this.#isLostConnection(error, op)) {
      this.violation('lost-connection-without-a-cause', op, `at "${op.step}": ${op.error}`)
    }
  }

  // --- the comparison, while the load rests

  compare(found: ISavedRow[], counters: ICounter[]): void {
    this.comparedRows += found.length
    this.#compareCounters(found, counters)
    const byOp = new Map<string, ISavedRow[]>()
    for (const row of found) {
      const rows = byOp.get(row.op)
      if (rows) rows.push(row)
      else byOp.set(row.op, [row])
    }
    for (const op of this.#ops.values()) {
      const rows = byOp.get(op.name) ?? []
      byOp.delete(op.name)
      if (op.outcome !== 'open') this.#compareOp(op, rows)
    }
    for (const [name, rows] of byOp) {
      this.violation('rows-that-came-later', undefined, `${rows.length} rows of ${name}, which was compared in an earlier round`)
    }
    this.#ops = new Map([...this.#ops].filter(([, { outcome }]) => outcome === 'open'))
  }

  #compareOp(op: Op, rows: ISavedRow[]): void {
    const report = (type: string, difference: string): void => {
      const { deciding, step, error } = op
      const request = deciding
        ? `${deciding.via} ${deciding.isSent ? 'sent' : 'not sent'}, answer ${deciding.answer} ${deciding.error ?? ''}`
        : 'nothing decided'
      this.violation(type, op, `${difference}; step "${step}", ${request}; the caller got ${error ?? 'no error'}`)
    }

    const wrongIds = rows.filter(({ seq, id }) => op.ids.has(seq) && op.ids.get(seq) !== id)
    if (wrongIds.length > 0) {
      const [{ seq, id }] = wrongIds
      report('id-of-another-row', `${wrongIds.length} ids are wrong, such as seq ${seq}: returned ${op.ids.get(seq)}, in the table ${id}`)
    }

    const fromAfter = difference(op, op.after, rows)
    if (op.outcome === 'saved') {
      if (fromAfter) report('saved-but-not-in-the-table', fromAfter)
      return
    }
    if (op.batch !== undefined) {
      const isWholeBatches = rows.length % op.batch === 0 || rows.length === op.after.size
      const fromStart = difference(op, new Map([...op.after].slice(0, rows.length)), rows)
      if (fromStart || !isWholeBatches) report('batches-with-a-gap', fromStart ?? `${rows.length} rows, one batch has ${op.batch}`)
      return
    }
    const fromBefore = difference(op, op.before, rows)
    if (op.outcome === 'failed' && fromBefore) report('failed-but-in-the-table', fromBefore)
    if (op.outcome === 'unknown' && fromAfter && fromBefore) {
      report('unknown-and-only-a-part', `against all: ${fromAfter}; against none: ${fromBefore}`)
    }
  }

  /** Each addition under the named lock saved the value it made. So they must be base + 1, base + 2 and so on, each once. */
  #compareCounters(found: ISavedRow[], counters: ICounter[]): void {
    const additions = found.filter(({ op }) => this.opOf(op)?.kind === 'lock')
    for (const { id, value } of counters) {
      const base = this.#counterBase.get(id) ?? 0
      const made = additions.filter(({ seq }) => seq === id).map(({ num }) => num)
      made.sort((a, b) => a - b)
      if (value !== base + made.length || made.some((num, index) => num !== base + index + 1)) {
        const twice = made.filter((num, index) => num === made[index - 1])
        const detail = `counter ${id}: ${base} and ${made.length} additions, but it is ${value}; made twice: ${twice.slice(0, 6).join(', ') || 'none'}`
        this.violation('counter-lost-an-addition', undefined, detail)
      }
      this.count('additions under the lock', made.length)
      this.#counterBase.set(id, value)
    }
  }
}

const wasNeverAnswered = (request?: IDecidingRequest): boolean =>
  Boolean(request?.isSent) && request?.answer !== 'ok' && request?.answer !== 'refused'

function difference(op: Op, expected: TRows, rows: ISavedRow[]): string | undefined {
  const wrong: string[] = []
  const times = new Map<number, number>()
  for (const { seq, num, val } of rows) {
    times.set(seq, (times.get(seq) ?? 0) + 1)
    if (!expected.has(seq)) wrong.push(`seq ${seq} should not be there`)
    else if (expected.get(seq) !== num) wrong.push(`seq ${seq} has num ${num}, not ${expected.get(seq)}`)
    else if (val !== op.val(seq)) wrong.push(`seq ${seq} has the text ${JSON.stringify(val)}`)
  }
  const missing = [...expected.keys()].filter((seq) => !times.has(seq))
  const doubled = [...times.keys()].filter((seq) => times.get(seq)! > 1)
  if (missing.length > 0) wrong.unshift(`${missing.length} of ${expected.size} rows missing (seq ${missing.slice(0, 5).join(', ')})`)
  if (doubled.length > 0) wrong.unshift(`${doubled.length} rows doubled (seq ${doubled.slice(0, 5).join(', ')})`)
  if (wrong.length === 0) return undefined
  return `${wrong.slice(0, 4).join('; ')}${wrong.length > 4 ? `; and ${wrong.length - 4} more` : ''}`
}
