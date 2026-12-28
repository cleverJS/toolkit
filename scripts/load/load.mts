// A long mixed load on a small pool, with sessions that end and connections that are cut. A ledger of every call is
// compared with the tables. Run it before a release, after `pnpm build` and with the databases of docker-compose.test.yml:
//
//   node --expose-gc scripts/load/load.mts --lib mikro --db postgresql --seconds 540 --seed 1
//
// Exit code: 0 when all is right, 1 for a violation, 2 when the run could not start or did not finish.
// docs/what-to-test.md, "Before a release: a long load", explains the options and how to read a violation.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'

import { CuttingProxy } from './cutting-proxy.mts'
import { Disturbance } from './disturbance.mts'
import { currentOp } from './driver-watch.mts'
import { Ledger } from './ledger.mts'
import { addressOf, CannotRunError, type IObserver, openObserver, type TDatabase, type TLibrary } from './observers.mts'
import { type ILoad, OPERATIONS, plainKnexTransaction, weightsFor } from './operations.mts'
import { Random } from './random.mts'
import { type ISide, type IToolkit, loadToolkit, openSide } from './sides.mts'

const REPOSITORY = resolve(import.meta.dirname, '../..')
const CALLERS = 12
const POOL_SIZE = 5
/** Between two rounds the load rests, and the ledger is compared with the tables. */
const ROUND_MS = 15_000
/** A driver needs up to 30 seconds to notice some of the cut connections, see KEEP_ALIVE. A call that takes much longer hangs. */
const DEADLINE_MS = 60_000
/** Beside plain Knex code a connection can stay in use for ever, so nobody waits long for one. */
const ACQUIRE_TIMEOUT_BESIDE_PLAIN_MS = 5000
const MEMORY_GROWTH_LIMIT_MB = 6

interface IOptions {
  library: TLibrary
  database: TDatabase
  seconds: number
  seed: number
  dist: string
  only?: string[]
  isCalm: boolean
  isBesidePlain: boolean
}

function readOptions(): IOptions {
  const { values } = parseArgs({
    options: {
      lib: { type: 'string' },
      db: { type: 'string' },
      seconds: { type: 'string', default: '60' },
      seed: { type: 'string', default: '1' },
      dist: { type: 'string', default: resolve(REPOSITORY, 'dist') },
      only: { type: 'string' },
      calm: { type: 'boolean', default: false },
      'beside-plain': { type: 'boolean', default: false },
    },
  })
  const check = (isRight: boolean, message: string): void => {
    if (!isRight) throw new CannotRunError(message)
  }
  const { lib, db } = values
  const [seconds, seed, dist, only] = [Number(values.seconds), Number(values.seed), resolve(values.dist), values.only?.split(',')]
  check(lib === 'mikro' || lib === 'knex', '--lib is mikro or knex')
  check(db === 'postgresql' || db === 'mssql', '--db is postgresql or mssql')
  check(seconds >= 5, '--seconds is a number from 5 on')
  check(Number.isInteger(seed) && seed >= 0, '--seed is a whole number')
  check(!only || only.every((name) => name in OPERATIONS), `--only takes some of ${Object.keys(OPERATIONS).join(',')}`)
  check(!values['beside-plain'] || lib === 'knex', '--beside-plain needs --lib knex')
  check(existsSync(resolve(dist, 'index.js')), `There is no build in ${dist}. Run pnpm build`)
  check(typeof globalThis.gc === 'function', 'Start it with node --expose-gc, to measure the memory')
  const [library, database] = [lib as TLibrary, db as TDatabase]
  return { library, database, seconds, seed, dist, only, isCalm: values.calm, isBesidePlain: values['beside-plain'] }
}

let isStopped = false

function say(text: string): void {
  if (!isStopped) process.stdout.write(`${text}\n`)
}

/** Whether it came true in time. */
async function until(milliseconds: number, isTrue: () => boolean | Promise<boolean>): Promise<boolean> {
  const end = Date.now() + milliseconds
  while (!(await isTrue())) {
    if (Date.now() > end) return false
    await sleep(50)
  }
  return true
}

async function endsWithin(milliseconds: number, work: Promise<unknown>): Promise<boolean> {
  return Promise.race([work.then(() => true), sleep(milliseconds, false, { ref: false })])
}

class LoadRun {
  readonly #options: IOptions
  readonly #observer: IObserver
  readonly #proxy: CuttingProxy
  readonly #disturbance: Disturbance
  readonly #ledger: Ledger
  readonly #randoms: Random[]
  readonly #toolkit: IToolkit
  /** The heap after each round, in MB. */
  readonly #heaps: number[] = []
  #side!: ISide
  #proxyPort = 0
  #cleaning?: Promise<void>

  constructor(options: IOptions, observer: IObserver) {
    const { database, dist, seed, isBesidePlain } = options
    this.#options = options
    this.#observer = observer
    this.#toolkit = loadToolkit(dist)
    this.#proxy = new CuttingProxy(addressOf(database))
    this.#disturbance = new Disturbance({ seed, observer, proxy: this.#proxy })
    this.#randoms = Array.from({ length: CALLERS }, (_value, index) => new Random(seed * 1000 + index))
    this.#ledger = new Ledger({
      seed,
      deadlineMs: DEADLINE_MS,
      isBesidePlain,
      lastDisturbedAt: () => this.#disturbance.lastAt,
      toolkit: this.#toolkit,
    })
  }

  /** The result says whether all was right. */
  async run(): Promise<boolean> {
    this.#reportWhatNobodyCatches()
    await this.#observer.createTables()
    this.#proxyPort = await this.#proxy.listen()
    this.#side = await this.#openSide()
    const disturbing = this.#options.isCalm ? undefined : this.#disturbance.run()
    const endsAt = Date.now() + this.#options.seconds * 1000
    let isAtRest = true
    for (let round = 1; isAtRest && Date.now() < endsAt - 2000; round++) {
      await this.#load(Math.min(Date.now() + ROUND_MS, endsAt))
      isAtRest = await this.#rest()
      await this.#compare(`round ${round}`)
      if (isAtRest && this.#options.isBesidePlain) this.#side = await this.#openSide()
    }
    this.#disturbance.stop()
    await disturbing
    if (isAtRest) await this.#checkTheEnd()
    this.#printReport()
    return this.#ledger.violationCounts.size === 0
  }

  /** Ends the sessions and drops the tables, whatever has happened before. */
  cleanUp(): Promise<void> {
    this.#cleaning ??= (async () => {
      await this.#proxy.close().catch(() => undefined)
      await this.#observer.endAllSessions()
      await this.#observer.dropTables()
      await this.#observer.close()
    })()
    return this.#cleaning
  }

  #openSide(): Promise<ISide> {
    const { dist, library, database, isBesidePlain } = this.#options
    return openSide({
      dist,
      library,
      database,
      proxyPort: this.#proxyPort,
      poolSize: POOL_SIZE,
      // Longer than the deadline, so that a connection that is never given back shows as a hang.
      acquireTimeoutMs: isBesidePlain ? ACQUIRE_TIMEOUT_BESIDE_PLAIN_MS : DEADLINE_MS * 2,
      watcher: {
        opOf: this.#ledger.opOf.bind(this.#ledger),
        violation: this.#ledger.violation.bind(this.#ledger),
        beforeDecidingRequest: this.#disturbance.beforeDecidingRequest.bind(this.#disturbance),
      },
    })
  }

  #reportWhatNobodyCatches(): void {
    const report = (type: string, error: any): void => this.#ledger.violation(type, currentOp.getStore(), String(error?.stack ?? error))
    // MikroORM writes each lost connection to the console.
    console.error = () => undefined
    process.on('unhandledRejection', (error) => report('unhandled-rejection', error))
    process.on('uncaughtException', (error) => report('uncaught-exception', error))
    process.removeAllListeners('warning').on('warning', (warning) => {
      // The parallel queries of the plain Knex code make `pg` warn.
      const isByPlainCode = this.#options.isBesidePlain && warning.name === 'DeprecationWarning'
      if (warning.name !== 'ExperimentalWarning' && !isByPlainCode) report('process-warning', warning)
    })
  }

  // --- the load

  async #load(stopAt: number): Promise<void> {
    const { database, only, isCalm, isBesidePlain } = this.#options
    const weights = weightsFor({ database, only, hasSingleCalls: !isBesidePlain })
    if (Object.keys(weights).length === 0) throw new CannotRunError('None of the operations of --only runs with these options')
    const isOver = (): boolean => Date.now() > stopAt || this.#ledger.hasHang
    if (isBesidePlain) await this.#callPlainKnex(this.#randoms[0], isOver)
    const from = Date.now()
    if (!isCalm) this.#disturbance.startRound(from, stopAt)
    const callers = this.#randoms.map((random) => this.#call(random, weights, isOver))
    const ending = sleep(stopAt - from).then(() => this.#disturbance.endRound())
    // The deadline of each call has passed by then, so the ledger has the hang already.
    await endsWithin(stopAt - from + DEADLINE_MS + 3000, Promise.all(callers))
    await ending
  }

  async #call(random: Random, weights: Record<string, number>, isOver: () => boolean): Promise<void> {
    const load = this.#loadOf(random)
    while (!isOver()) {
      const operation = OPERATIONS[random.weighted(weights)].run
      await (random.chance(0.5) ? load.side.asRequest(() => operation(load)) : operation(load))
    }
  }

  /**
   * Two plain transactions at once leave an open transaction in the pool. The first two run alone: only an idle connection
   * can take the rows of the next caller with it. A busy one gives an error. Later ones run beside the load.
   */
  async #callPlainKnex(random: Random, isOver: () => boolean): Promise<void> {
    const callTwo = (): Promise<unknown> => Promise.all([1, 2].map(() => plainKnexTransaction(this.#side, random)))
    // A plain call can stay open for ever.
    await endsWithin(1000, callTwo())
    void (async () => {
      for (;;) {
        await sleep(random.int(200, 1000))
        if (isOver()) return
        void callTwo()
      }
    })()
  }

  #loadOf(random: Random): ILoad {
    const { library, database, isBesidePlain } = this.#options
    return { ledger: this.#ledger, side: this.#side, toolkit: this.#toolkit, random, library, database, hasSingleCalls: !isBesidePlain }
  }

  // --- the rest between two rounds

  /** Waits until nothing runs any more. When something stays, it ends the sessions, and the result is false: the load does not go on. */
  async #rest(): Promise<boolean> {
    const { hasHang, pending } = this.#ledger
    const { isBesidePlain } = this.#options
    if (hasHang) await this.#explainTheHang()
    // Beside plain Knex code a connection can stay in use, and the rows of its transaction are gone only when its session is.
    if (isBesidePlain) await endsWithin(3000, this.#side.close())
    const isAtRest = !hasHang && (isBesidePlain || (await this.#checkThePool()))
    if (!isAtRest || isBesidePlain) await this.#observer.endAllSessions()
    if (!isAtRest) await until(3000, () => pending.size === 0)
    return isAtRest
  }

  async #explainTheHang(): Promise<void> {
    const { pending } = this.#ledger
    const { used, waiting } = this.#side.pool()
    const { dirty } = await this.#observer.sessions()
    say(`open calls: ${[...pending].map(({ kind, name, step }) => `${kind} ${name} at "${step}"`).join('; ')}`)
    say(
      `sessions at work: ${dirty.join(' ') || 'none'}; pool: ${JSON.stringify(this.#side.pool())}; open at the proxy: ${this.#proxy.openConnections}`
    )
    if (used > 0 && waiting >= pending.size) {
      const detail = `${used} connections are in use, but all ${pending.size} open calls wait for one`
      this.#ledger.violation('connection-not-given-back', undefined, detail)
    }
  }

  async #checkThePool(): Promise<boolean> {
    let isAtRest = true
    const check = async (type: string, isTrue: () => boolean | Promise<boolean>, detail: () => string): Promise<void> => {
      if (await until(8000, isTrue)) return
      isAtRest = false
      this.#ledger.violation(type, undefined, `every call has settled, but ${detail()}`)
    }
    const pool = this.#side.pool
    const poolAsText = (): string => `the pool is ${JSON.stringify(pool())}`
    await check('connection-not-given-back', () => pool().used + pool().waiting + pool().pending === 0, poolAsText)
    // Fewer is normal: Knex keeps an ended connection in the pool, and tests it at its next use.
    const isInThePool = (): boolean => this.#proxy.openConnections <= pool().free + pool().used + pool().pending
    await check('connection-outside-the-pool', isInThePool, () => `${this.#proxy.openConnections} connections are open, ${poolAsText()}`)
    let sessions = await this.#observer.sessions()
    const isClean = async (): Promise<boolean> => {
      sessions = await this.#observer.sessions()
      return sessions.dirty.length === 0 && sessions.count <= POOL_SIZE
    }
    await check('dirty-session', isClean, () => `of ${sessions.count} sessions these are not clean: ${sessions.dirty.join(' ')}`)
    return isAtRest
  }

  async #compare(name: string): Promise<void> {
    const before = this.#ledger.comparedRows
    this.#ledger.compare(await this.#observer.savedRows(), await this.#observer.counters())
    await this.#observer.emptyTheRows()
    const heapMb = await measureHeap()
    this.#heaps.push(heapMb)
    const violations = [...this.#ledger.violationCounts.values()].reduce((sum, count) => sum + count, 0)
    say(
      `${name}: ${this.#ledger.comparedRows - before} rows compared, heap ${heapMb} MB; so far ${this.#disturbance.endedSessions} sessions ended, ` +
        `${this.#proxy.cuts} connections cut, ${violations} violations`
    )
  }

  // --- the end

  /** The same pool still works, and nothing stays behind it. */
  async #checkTheEnd(): Promise<void> {
    const calls = this.#randoms.map((random) => OPERATIONS[random.one(['transaction', 'stream', 'singleCalls'])].run(this.#loadOf(random)))
    await endsWithin(DEADLINE_MS + 3000, Promise.all(calls))
    await this.#rest()
    await this.#compare('after the load')

    if (!(await endsWithin(20_000, this.#side.close()))) {
      this.#ledger.violation('pool-does-not-close', undefined, `after 20 seconds it is ${JSON.stringify(this.#side.pool())}`)
    }
    const isAllClosed = async (): Promise<boolean> => this.#proxy.openConnections === 0 && (await this.#observer.sessions()).count === 0
    if (!(await until(5000, isAllClosed))) {
      this.#ledger.violation('session-after-the-close', undefined, `${this.#proxy.openConnections} connections are still open`)
    }
    this.#checkMemory()
  }

  #checkMemory(): void {
    // The first round fills caches.
    const heaps = this.#heaps.slice(1)
    if (heaps.length < 5) return
    const third = Math.floor(heaps.length / 3)
    const median = (numbers: number[]): number => [...numbers].sort((a, b) => a - b)[Math.floor(numbers.length / 2)]
    const growthMb = median(heaps.slice(-third)) - median(heaps.slice(0, third))
    if (growthMb > MEMORY_GROWTH_LIMIT_MB) {
      const detail = `${growthMb.toFixed(1)} MB from the first to the last third, MB after each round: ${heaps.join(', ')}`
      this.#ledger.violation('memory-grows', undefined, detail)
    }
  }

  #printReport(): void {
    const { outcomes, counts, comparedRows, violations, violationCounts } = this.#ledger
    const { library, database, seconds, seed } = this.#options
    const line = (name: string, saved: unknown, failed: unknown, unknown: unknown): void =>
      say(`${name.padEnd(36)}${String(saved).padStart(8)}${String(failed).padStart(8)}${String(unknown).padStart(9)}`)
    say('')
    line('operation', 'saved', 'failed', 'unknown')
    const all = { saved: 0, failed: 0, unknown: 0 }
    for (const [kind, { saved, failed, unknown }] of [...outcomes].sort(([a], [b]) => a.localeCompare(b))) {
      line(kind, saved, failed, unknown)
      all.saved += saved
      all.failed += failed
      all.unknown += unknown
    }
    say([...counts].map(([name, count]) => `${name}: ${count}`).join(', '))

    say(`\n${library} on ${database}, ${seconds} seconds, seed ${seed}`)
    say(`calls: ${all.saved} saved, ${all.failed} failed (most of them on purpose), ${all.unknown} unknown`)
    say(`rows compared: ${comparedRows}`)
    say(`sessions ended: ${this.#disturbance.endedSessions}, connections cut: ${this.#proxy.cuts}`)
    say(`memory: ${this.#heaps[0]} MB after the first round, ${this.#heaps.at(-1)} MB at the end`)
    say(`violations: ${[...violationCounts].map(([type, count]) => `${count} ${type}`).join(', ') || 'none'}`)
    for (const { type, op, detail, second } of violations) say(`- [${type}] ${op ?? 'no operation'}, at ${second} s: ${detail}`)
  }
}

/** What the program still holds after a garbage collection, in MB. */
async function measureHeap(): Promise<number> {
  // One run leaves what is freed by finalizers.
  for (let turn = 0; turn < 4; turn++) {
    await sleep(20)
    globalThis.gc!()
  }
  const { heapUsed, external } = process.memoryUsage()
  return Math.round((heapUsed + external) / 1024 / 102.4) / 10
}

async function main(): Promise<number> {
  const options = readOptions()
  // As in the tests, a variable of the shell wins over the file.
  process.loadEnvFile(resolve(REPOSITORY, '.env.test'))
  const run = new LoadRun(options, await openObserver(options.database, options.library))
  const stop = async (signal: string): Promise<void> => {
    say(`${signal}: the run stops and drops its tables`)
    isStopped = true
    await run.cleanUp().catch(() => undefined)
    process.exit(2)
  }
  process.once('SIGINT', stop).once('SIGTERM', stop)
  try {
    return (await run.run()) ? 0 : 1
  } finally {
    await run.cleanUp().catch((error) => say(`The tables could not be dropped: ${error?.message}`))
  }
}

main()
  .catch((error) => {
    const isExplained = error instanceof CannotRunError || String(error?.code).startsWith('ERR_PARSE_ARGS')
    say(isExplained ? error.message : `The program itself failed: ${error?.stack ?? error}`)
    return 2
  })
  .then((code) => process.stdout.write('', () => process.exit(isStopped ? 2 : code)))
