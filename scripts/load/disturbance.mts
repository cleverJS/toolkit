// What disturbs the load: sessions that the server ends, and connections that the proxy cuts.
import { setTimeout as sleep } from 'node:timers/promises'

import type { CuttingProxy, TCut } from './cutting-proxy.mts'
import type { IObserver } from './observers.mts'
import { Random } from './random.mts'

type TPhase = 'calm' | 'end sessions' | 'cut connections' | 'both'

/** Each round starts calm, so that the pool fills, and has a second calm part. */
const PHASES: [until: number, phase: TPhase][] = [
  [0.12, 'calm'],
  [0.42, 'end sessions'],
  [0.5, 'calm'],
  [0.8, 'cut connections'],
  [1, 'both'],
]

export class Disturbance {
  endedSessions = 0
  readonly #random: Random
  readonly #observer: IObserver
  readonly #proxy: CuttingProxy
  #round?: { from: number; to: number }
  #lastEndedAt = 0
  #isOver = false

  constructor(options: { seed: number; observer: IObserver; proxy: CuttingProxy }) {
    this.#random = new Random(options.seed * 7919 + 13)
    this.#observer = options.observer
    this.#proxy = options.proxy
  }

  /** When it last disturbed the load. After `stop()` it is 0: from then on nothing explains a lost connection. */
  get lastAt(): number {
    return this.#isOver ? 0 : Math.max(this.#lastEndedAt, this.#proxy.lastCutAt)
  }

  startRound(from: number, to: number): void {
    this.#round = { from, to }
  }

  endRound(): void {
    this.#round = undefined
    this.#proxy.disarm()
  }

  /** Runs until `stop()`. */
  async run(): Promise<void> {
    await Promise.all([this.#endSessions(), this.#cutConnections()])
  }

  stop(): void {
    this.#isOver = true
  }

  /** Called right before a request that decides an operation. The answer to a COMMIT is the most interesting one to lose. */
  beforeDecidingRequest(localPort: number | undefined): void {
    if (this.#isCutting() && this.#random.chance(0.05)) {
      this.#proxy.cut(localPort, this.#random.one<TCut>(['before', 'after']), this.#random.chance(0.5))
    }
  }

  async #endSessions(): Promise<void> {
    while (!this.#isOver) {
      await sleep(this.#random.int(120, 520))
      if (!['end sessions', 'both'].includes(this.#phase())) continue
      // The caller can get its error before the observer gets its answer.
      this.#lastEndedAt = Date.now()
      if (await this.#observer.endOneSession(this.#random.int(0, 1_000_000))) this.endedSessions += 1
      this.#lastEndedAt = Date.now()
    }
  }

  async #cutConnections(): Promise<void> {
    while (!this.#isOver) {
      await sleep(this.#random.int(150, 600))
      if (!this.#isCutting()) continue
      this.#proxy.cutOne(this.#random.int(0, 1_000_000), this.#random.one<TCut>(['now', 'before', 'after']), this.#random.chance(0.5))
    }
  }

  #isCutting(): boolean {
    return ['cut connections', 'both'].includes(this.#phase())
  }

  #phase(): TPhase {
    if (!this.#round) return 'calm'
    const share = (Date.now() - this.#round.from) / (this.#round.to - this.#round.from)
    return PHASES.find(([until]) => share < until)?.[1] ?? 'calm'
  }
}
