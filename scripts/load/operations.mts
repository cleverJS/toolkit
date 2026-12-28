// The operations of the load. Each one writes rows under its own name, and keeps in `op.after`
// what the table must hold when the call resolves.
import { pipeline, Readable, Transform } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'

import { textOf } from './driver-watch.mts'
import { type Ledger, numOf, Op, PlannedError, type TPlan, type TRows } from './ledger.mts'
import { FIXED_ROWS, fixedValue, type TDatabase, type TLibrary } from './observers.mts'
import type { Random } from './random.mts'
import { BATCH_ROWS, type ISide, type IToolkit } from './sides.mts'

export interface ILoad {
  ledger: Ledger
  side: ISide
  toolkit: IToolkit
  random: Random
  library: TLibrary
  database: TDatabase
  /** False beside plain Knex code: a single call outside a transaction can lose its row there, see docs/transactions.md. */
  hasSingleCalls: boolean
}

type TOperation = (load: ILoad) => Promise<void>
type TReading = 'whole' | 'slow' | 'pipeline' | 'stopped' | 'destroyed'

const ISOLATION_LEVELS = ['read uncommitted', 'read committed', 'repeatable read', 'serializable']
/** Longer than the column `val`. */
const REFUSED_VALUE = 'y'.repeat(200)
/** The code that createTables() has inserted. */
const TAKEN = { code: 'taken' }

const plannedError = (op: Op): PlannedError => new PlannedError(`planned ${op.name}`)

function someLevel(random: Random, share: number): { isolationLevel: string } | undefined {
  return random.chance(share) ? { isolationLevel: random.one(ISOLATION_LEVELS) } : undefined
}

/** insertMany(), with a note of the id that came back for each item. */
async function insertMany({ ledger, side }: ILoad, op: Op, items: { seq: number }[], options?: { batchSize?: number }): Promise<void> {
  const answer = await side.rows.insertMany(items, options)
  ledger.expect(answer.length === items.length, 'wrong-answer', op, () => `insertMany gave ${answer.length}, not ${items.length}`)
  for (const [seq, id] of side.idsOf(answer, items)) op.ids.set(seq, id)
}

// --- streams

const someReading = (random: Random): TReading => random.weighted<TReading>({ whole: 40, slow: 15, pipeline: 15, stopped: 20, destroyed: 10 })

interface IReadRows {
  rows: any[]
  /** The end was reached. */
  isWhole: boolean
}

async function read(stream: any, reading: TReading, random: Random): Promise<IReadRows> {
  const rows: any[] = []
  if (reading === 'pipeline') {
    await new Promise<void>((resolve, reject) => {
      const sink = new Transform({ objectMode: true, transform: (row, _encoding, done) => done(null, void rows.push(row)) })
      pipeline(stream, sink, (error) => (error ? reject(error) : resolve()))
      sink.resume()
    })
    return { rows, isWhole: true }
  }
  const stopAt = random.int(1, 700)
  const restAfter = random.int(20, 400)
  for await (const row of stream) {
    rows.push(row)
    if (reading === 'slow' && rows.length % restAfter === 0) await sleep(random.int(1, 25))
    if (reading === 'stopped' && rows.length >= stopAt) return { rows, isWhole: false }
    if (reading === 'destroyed' && rows.length >= stopAt) {
      stream.destroy()
      return { rows, isWhole: false }
    }
  }
  return { rows, isWhole: true }
}

function checkRows(ledger: Ledger, op: Op, { rows, isWhole }: IReadRows, expected: number, isRight: (row: any, index: number) => boolean): void {
  const wrong = rows.findIndex((row, index) => !isRight(row, index))
  ledger.expect(wrong === -1, 'stream-gave-a-wrong-row', op, () => `row ${wrong} is ${JSON.stringify(rows[wrong])}`)
  ledger.expect(!isWhole || rows.length === expected, 'stream-ended-early-without-an-error', op, () => `${rows.length} of ${expected} rows`)
  if (isWhole) ledger.count('streams read to the end')
}

/** A stream of the fixed table without a transaction. */
const stream: TOperation = async ({ ledger, side, toolkit, random }) => {
  const op = ledger.open('stream')
  const upTo = random.one([1, 40, 1000, 2500, FIXED_ROWS])
  const reading = someReading(random)
  const way = random.one(['repository', 'builder', 'raw'])
  await ledger.attempt(op, 'ok', false, async () => {
    op.step = `${way} ${reading} ${upTo}`
    const rows =
      way === 'repository'
        ? side.fixed.stream({ condition: toolkit.where({ id: { $lte: upTo } }), sort: { id: 'asc' } })
        : await side.scope.stream(side.fixedRows(upTo, way === 'raw'))
    const isRight = ({ id, val }: any, index: number): boolean => id === index + 1 && val === fixedValue(id)
    checkRows(ledger, op, await read(rows, reading, random), upTo, isRight)
  })
}

/** A transaction that writes rows, streams them back, and goes on. */
const streamInTransaction: TOperation = async (load) => {
  const { ledger, side, toolkit, random } = load
  const op = ledger.open('stream in a transaction')
  const planned = plannedError(op)
  const plan = random.weighted<TPlan>({ ok: 75, 'own error': 25 })
  const size = random.one([3, 60, 500, 900])
  const reading = someReading(random)
  const way = random.one(['repository', 'builder', 'raw'])
  const isLeftOpen = random.chance(0.15)

  const work = async (): Promise<void> => {
    op.step = 'insertMany'
    await insertMany(load, op, op.rows(0, size))
    op.expectRows(0, size)
    op.step = `stream ${way} ${reading}${isLeftOpen ? ', left open' : ''}`
    const rows =
      way === 'repository'
        ? side.rows.stream({ condition: toolkit.where({ op: op.name }), sort: { seq: 'asc' } })
        : await side.scope.stream(side.rowsOf(op.name, way === 'raw'))
    if (!isLeftOpen) {
      const isRight = ({ seq, num, val }: any, index: number): boolean => seq === index && num === numOf(seq) && val === op.val(seq)
      checkRows(ledger, op, await read(rows, reading, random), size, isRight)
      op.step = `insert after ${op.step}`
      await side.rows.insert(op.row(5000))
      op.expectRows(5000, 1)
    }
    if (plan === 'own error') throw planned
  }
  await ledger.attempt(op, plan, true, () => side.scope.transaction(work, someLevel(random, 0.2)), planned)
}

/** PostgreSQL: a count and a stream in one snapshot, while others write. */
const snapshot: TOperation = async ({ ledger, side, toolkit, random }) => {
  const op = ledger.open('snapshot')
  const work = async (): Promise<void> => {
    const condition = toolkit.where({ seq: { $lt: 4 } })
    op.step = 'count'
    const count = await side.rows.count(condition)
    op.step = 'stream'
    const { rows } = await read(side.rows.stream({ condition, sort: { id: 'asc' } }), 'whole', random)
    const ids = new Set(rows.map(({ id }) => id)).size
    ledger.expect(
      rows.length === count && ids === count,
      'stream-differs-from-its-snapshot',
      op,
      () => `count ${count}, but ${rows.length} rows and ${ids} ids`
    )
  }
  await ledger.attempt(op, 'ok', false, () => side.scope.transaction(work, { isolationLevel: 'repeatable read' }))
}

// --- transactions

const transaction: TOperation = async (load) => {
  const { ledger, side, toolkit, random } = load
  const op = ledger.open('transaction')
  const planned = plannedError(op)
  const plan = random.weighted<TPlan>({ ok: 60, 'own error': 20, 'rollback-only': 10, 'duplicate key': 10 })
  const more = random.int(2, 40)

  const work = async (): Promise<void> => {
    op.step = 'insert'
    const first = await side.rows.insert(op.row(0))
    op.ids.set(0, first.id)
    op.step = 'insertMany'
    await insertMany(load, op, op.rows(1, more))
    op.expectRows(0, more + 1)
    op.step = 'updateById'
    const changed = await side.rows.updateById(first.id, { num: 777 })
    op.after.set(0, 777)
    ledger.expect(changed.num === 777 && changed.seq === 0, 'wrong-answer', op, () => `updateById gave ${JSON.stringify(changed)}`)
    op.step = 'update'
    const updated = await side.rows.update(toolkit.where({ op: op.name, seq: 2 }), { num: 778 })
    op.after.set(2, 778)
    op.step = 'delete'
    const deleted = await side.rows.delete(toolkit.where({ op: op.name, seq: 1 }))
    op.after.delete(1)
    ledger.expect(updated === 1 && deleted === 1, 'wrong-answer', op, () => `updated ${updated}, deleted ${deleted}`)
    if (plan === 'rollback-only') {
      op.step = 'swallowed error'
      await side.unique.insert(TAKEN).catch(() => undefined)
      await side.rows.insert(op.row(900)).catch(() => undefined)
      return
    }
    op.step = 'count'
    const count = await side.rows.count(toolkit.where({ op: op.name }))
    ledger.expect(count === op.after.size, 'wrong-answer', op, () => `count ${count}, not ${op.after.size}`)
    op.step = 'end'
    if (plan === 'duplicate key') await side.unique.insert(TAKEN)
    if (plan === 'own error') throw planned
  }
  await ledger.attempt(op, plan, true, () => side.scope.transaction(work, someLevel(random, 0.4)), planned)
}

type TNestedEnd = 'ok' | 'own error' | 'duplicate key' | 'failing source' | 'own error after many rows'

/** Nested transactions, some of which fail and are caught. */
const nested: TOperation = async (load) => {
  const { ledger, side, toolkit, random } = load
  const op = ledger.open('nested transactions')
  const planned = plannedError(op)
  const plan = random.weighted<TPlan>({ ok: 70, 'own error': 30 })
  const isThrownInside = random.chance(0.5)
  const steps = random.int(1, 3)

  const inner = async (from: number, depth: number, end: TNestedEnd): Promise<void> => {
    const error = new PlannedError(`nested ${op.name}`)
    const size = end === 'own error after many rows' ? random.int(300, 1000) : random.int(1, 20)
    const kept = new Map(op.after)
    try {
      await side.scope.transaction(async () => {
        op.step = `nested ${depth}, ${end}`
        if (random.chance(0.4)) await side.rows.bulkInsert(Readable.from(op.rows(from, size)))
        else await insertMany(load, op, op.rows(from, size))
        op.expectRows(from, size)
        if (depth < 2 && random.chance(0.4)) await inner(from + 5000, depth + 1, random.one(['ok', 'own error', 'duplicate key']))
        op.step = `nested ${depth}, ${end}, end`
        if (end === 'duplicate key') await side.unique.insert(TAKEN)
        if (end === 'failing source') await side.rows.bulkInsert(Readable.from(source(op, from + 2000, 40, 'fails late', error)))
        if (end === 'own error' || end === 'own error after many rows') throw error
      })
      ledger.expect(end === 'ok', 'success-instead-of-an-error', op, () => `a nested transaction with the end "${end}"`)
    } catch (caught) {
      op.after = kept
      const isPlanned = caught === error || (end === 'duplicate key' && toolkit.isUniqueViolation(caught))
      ledger.expect(isPlanned || ledger.isExplained(caught, op), 'unexpected-error', op, () => `nested "${end}": ${textOf(caught)}`)
    }
  }

  const work = async (): Promise<void> => {
    op.step = 'outer insert'
    await insertMany(load, op, op.rows(0, 3))
    op.expectRows(0, 3)
    for (let step = 1; step <= steps; step++) {
      const end = random.weighted<TNestedEnd>({ ok: 35, 'own error': 25, 'duplicate key': 20, 'failing source': 10, 'own error after many rows': 10 })
      await inner(step * 20_000, 1, end)
      op.step = 'outer insert after a nested one'
      await side.rows.insert(op.row(10 + step))
      op.expectRows(10 + step, 1)
    }
    op.step = 'end'
    if (plan === 'ok') return
    if (!isThrownInside) throw planned
    await side.scope.transaction(async () => {
      await side.rows.insert(op.row(90))
      throw planned
    })
  }
  await ledger.attempt(op, plan, true, () => side.scope.transaction(work, someLevel(random, 0.08)), planned)
}

/** Read, change and write one counter under a named lock. */
const lock: TOperation = async (load) => {
  const { ledger, side, toolkit, random, library } = load
  // Most additions meet at one counter, so that many of them run at the same time.
  const id = random.chance(0.8) ? 1 : 2
  const name = `toolkit-load:${library}:${id}`
  if (random.chance(0.2)) return sharedLock(load, name, id)

  const op = ledger.open('lock')
  const planned = plannedError(op)
  const plan = random.weighted<TPlan>({ ok: 85, 'own error': 15 })
  const work = async (): Promise<void> => {
    op.step = 'lock'
    await side.scope.lock(name, { waitMs: 10_000 })
    op.step = 'read, change, write'
    const { value } = await side.counters.findById(id)
    if (random.chance(0.6)) await sleep(random.int(2, 15))
    if (random.chance(0.5)) await side.counters.updateById(id, { value: value + 1 })
    else await side.counters.update(toolkit.where({ id }), { value: value + 1 })
    await side.rows.insert(op.row(id, value + 1))
    op.after.set(id, value + 1)
    if (plan === 'own error') throw planned
  }
  await ledger.attempt(op, plan, true, () => side.scope.transaction(work), planned)
}

async function sharedLock({ ledger, side, random }: ILoad, name: string, id: number): Promise<void> {
  const op = ledger.open('shared lock')
  const work = async (): Promise<void> => {
    op.step = 'lock'
    await side.scope.lock(name, { waitMs: 10_000, mode: 'shared' })
    const first = await side.counters.findById(id)
    await sleep(random.int(1, 12))
    const second = await side.counters.findById(id)
    ledger.expect(first.value === second.value, 'counter-changed-under-a-shared-lock', op, () => `${first.value}, then ${second.value}`)
  }
  await ledger.attempt(op, 'ok', false, () => side.scope.transaction(work))
}

// --- inserts

type TSource = 'ready' | 'slow' | 'fails late' | 'refused value'

async function* source(op: Op, from: number, size: number, kind: TSource, error: Error): AsyncGenerator<object> {
  for (let index = 0; index < size; index++) {
    if (kind === 'slow' && index % 250 === 1) await sleep(8)
    const isLast = index === size - 1
    if (kind === 'fails late' && isLast) throw error
    yield kind === 'refused value' && isLast ? { ...op.row(from + index), val: REFUSED_VALUE } : op.row(from + index)
  }
}

const bulkInsert: TOperation = async ({ ledger, side, random, library, database, hasSingleCalls }) => {
  const isInBatches = random.chance(0.35)
  const isInTransaction = random.chance(0.5) || (isInBatches && !hasSingleCalls)
  const way = isInBatches ? 'batches' : database === 'mssql' ? 'BulkLoad' : 'COPY'
  const op = ledger.open(`bulkInsert ${way}${isInTransaction ? ' in a transaction' : ''}`)
  const planned = plannedError(op)
  const size = random.one([2, 130, 1500, 2600])
  const kind = random.weighted<TSource>({ ready: 50, slow: 20, 'fails late': 18, 'refused value': 12 })
  const plan: TPlan = kind === 'fails late' ? 'own error' : kind === 'refused value' ? 'refused value' : 'ok'
  const insertFrom = async (from: number): Promise<void> => {
    op.step = `bulkInsert ${kind} ${size}`
    const count = await (isInBatches ? side.batches : side.rows).bulkInsert(Readable.from(source(op, from, size, kind, planned)))
    ledger.expect(count === size, 'wrong-answer', op, () => `bulkInsert gave ${count}, not ${size}`)
  }

  if (!isInTransaction) {
    if (isInBatches) op.batch = BATCH_ROWS
    op.expectRows(0, size)
    await ledger.attempt(op, plan, false, () => insertFrom(0), planned)
    return
  }

  const isCaught = plan !== 'ok' && random.chance(0.5)
  // With Knex on SQL Server a value that is too long for BulkLoad (error 4815) ends the outer transaction too, see docs/transactions.md.
  const endsTheOuter = library === 'knex' && database === 'mssql' && kind === 'refused value' && !isInBatches
  const planAfterCatch: TPlan = endsTheOuter ? 'rollback-only' : 'ok'
  const work = async (): Promise<void> => {
    op.step = 'insert before'
    await side.rows.insert(op.row(0))
    op.expectRows(0, 1)
    if (isCaught) {
      await side.scope
        .transaction(() => insertFrom(100))
        .catch((error: unknown) => {
          const isPlanned = error === planned || kind === 'refused value'
          ledger.expect(isPlanned || ledger.isExplained(error, op), 'unexpected-error', op, () => `nested bulkInsert: ${textOf(error)}`)
        })
    } else {
      await insertFrom(100)
      op.expectRows(100, size)
    }
    op.step = `insert after ${op.step}`
    await side.rows.insert(op.row(1))
    op.expectRows(1, 1)
  }
  await ledger.attempt(op, isCaught ? planAfterCatch : plan, true, () => side.scope.transaction(work), planned)
}

/** One insertMany() of more rows than one statement takes. */
const largeInsertMany: TOperation = async (load) => {
  const { ledger, side, random, library, database } = load
  const isInTransaction = random.chance(0.5)
  const op = ledger.open(`large insertMany${isInTransaction ? ' in a transaction' : ''}`)
  const size = random.int(1001, 2600)
  const plan = random.weighted<TPlan>({ ok: 75, 'refused value': 25 })
  const items = op.rows(0, size)
  if (plan === 'refused value') items[size - 1].val = REFUSED_VALUE
  const batchSize = random.one([undefined, undefined, 170, 5000])
  const insert = (): Promise<void> => {
    op.step = `insertMany ${size}, batchSize ${batchSize ?? 'left out'}`
    return insertMany(load, op, items, batchSize ? { batchSize } : undefined)
  }
  op.expectRows(0, size)
  // The toolkit opens a transaction itself, except where one statement takes all rows.
  const isOneStatement = library === 'knex' && database === 'postgresql' && batchSize === 5000
  await ledger.attempt(op, plan, isInTransaction || !isOneStatement, () => (isInTransaction ? side.scope.transaction(insert) : insert()))
}

let copiesInWork = 0

/** Rows go from a stream into a bulkInsert(). It takes two connections, so only a few run at once: more could wait for each other. */
const copyFromStream: TOperation = async (load) => {
  const { ledger, side, toolkit, random } = load
  if (copiesInWork >= 2) return stream(load)
  copiesInWork += 1
  const op = ledger.open('bulkInsert from a stream')
  const upTo = random.one([50, 1200, FIXED_ROWS])
  const isInTransaction = random.chance(0.5)
  const isFromRepository = random.chance(0.5) || !isInTransaction
  op.expectRows(1, upTo)
  await ledger.attempt(op, 'ok', isInTransaction, async () => {
    op.step = 'open the stream'
    const rows = isFromRepository
      ? side.fixed.stream({ condition: toolkit.where({ id: { $lte: upTo } }), sort: { id: 'asc' } })
      : await side.scope.stream(side.fixedRows(upTo, false))
    const toRow = new Transform({ objectMode: true, transform: ({ id }, _encoding, done) => done(null, op.row(id)) })
    const insert = async (): Promise<void> => {
      op.step = `bulkInsert ${upTo}`
      const count = await side.rows.bulkInsert(pipeline(rows, toRow, () => undefined))
      ledger.expect(count === upTo, 'wrong-answer', op, () => `bulkInsert gave ${count}, not ${upTo}`)
    }
    try {
      await (isInTransaction ? side.scope.transaction(insert) : insert())
    } finally {
      rows.destroy()
    }
  })
  copiesInWork -= 1
}

// --- single calls

/** Changes of saved rows, one call at a time or together in a transaction. */
const changes: TOperation = async (load) => {
  const { ledger, side, toolkit, random, library } = load
  const op = ledger.open('changes')
  const size = random.int(5, 60)
  op.expectRows(0, size)
  op.step = 'insertMany'
  // MikroORM opens a transaction for every insertMany() of more than one row.
  if ((await ledger.attempt(op, 'ok', library === 'mikro', () => insertMany(load, op, op.rows(0, size)))) !== 'saved') return

  const isById = random.chance(0.5)
  const one = toolkit.where({ op: op.name, seq: 3 })
  const steps: { step: string; apply: (rows: TRows) => unknown; call: () => Promise<any>; isRight: (answer: any) => boolean }[] = [
    {
      step: 'update',
      apply: (rows) => [0, 1, 2].forEach((seq) => rows.set(seq, 501)),
      call: () => side.rows.update(toolkit.where({ op: op.name, seq: { $lt: 3 } }), { num: 501 }),
      isRight: (count) => count === 3,
    },
    {
      step: isById ? 'updateById' : 'updateOne',
      apply: (rows) => rows.set(3, 502),
      call: () => (isById ? side.rows.updateById(op.ids.get(3), { num: 502 }) : side.rows.updateOne(one, { num: 502 })),
      isRight: ({ seq, num }) => seq === 3 && num === 502,
    },
    {
      step: 'delete',
      apply: (rows) => rows.delete(4),
      call: () => side.rows.delete(toolkit.where({ op: op.name, seq: 4 })),
      isRight: (count) => count === 1,
    },
  ]
  const change = async (some: typeof steps): Promise<void> => {
    for (const { step, call, isRight } of some) {
      op.step = step
      const answer = await call()
      ledger.expect(isRight(answer), 'wrong-answer', op, () => `${step} gave ${JSON.stringify(answer)}`)
    }
  }
  /** The rows after the steps are foreseen before the call, because its outcome can stay unknown. */
  const foresee = (some: typeof steps): void => {
    op.before = new Map(op.after)
    for (const { apply } of some) apply(op.after)
  }

  if (random.chance(0.5)) {
    const planned = plannedError(op)
    const plan: TPlan = random.chance(0.3) ? 'own error' : 'ok'
    foresee(steps)
    const work = async (): Promise<void> => {
      await change(steps)
      if (plan === 'own error') throw planned
    }
    await ledger.attempt(op, plan, true, () => side.scope.transaction(work), planned)
    return
  }
  for (const step of steps) {
    foresee([step])
    if ((await ledger.attempt(op, 'ok', false, () => change([step]))) !== 'saved') return
  }
}

/** Calls of independent requests at the same time, without a transaction. */
const singleCalls: TOperation = async ({ ledger, side, toolkit, random }) => {
  const insertAndFind = async (): Promise<void> => {
    const op = ledger.open('single insert')
    op.expectRows(0, 1)
    op.step = 'insert'
    const outcome = await ledger.attempt(op, 'ok', false, async () => {
      const saved = await side.rows.insert(op.row(0))
      op.ids.set(0, saved.id)
      ledger.expect(saved.op === op.name && saved.id > 0, 'wrong-answer', op, () => `insert gave ${JSON.stringify(saved)}`)
    })
    if (outcome !== 'saved') return
    const reader = ledger.open('single read')
    reader.step = 'findOne'
    await ledger.attempt(reader, 'ok', false, async () => {
      const found = await side.rows.findOne(toolkit.where({ op: op.name }))
      ledger.expect(found?.val === op.val(0), 'wrong-answer', reader, () => `findOne of a saved row gave ${JSON.stringify(found)}`)
    })
  }
  const readFixed = async (): Promise<void> => {
    const op = ledger.open('single read')
    await ledger.attempt(op, 'ok', false, async () => {
      op.step = 'findById'
      const id = random.int(1, FIXED_ROWS)
      const found = await side.fixed.findById(id)
      ledger.expect(found?.val === fixedValue(id), 'wrong-answer', op, () => `findById(${id}) gave ${JSON.stringify(found)}`)
      op.step = 'findAll'
      const part = await side.fixed.findAll({ sort: { id: 'asc' }, paginator: toolkit.paginator(200) })
      ledger.expect(part.length === 200 && part[199].id === 200, 'wrong-answer', op, () => `findAll gave ${part.length} rows`)
      op.step = 'count'
      const count = await side.fixed.count()
      ledger.expect(count === FIXED_ROWS, 'wrong-answer', op, () => `count gave ${count}`)
    })
  }
  await Promise.all([insertAndFind(), readFixed(), insertAndFind()])
}

/** Other code of the service: a Knex transaction with parallel queries, some of which fail. The ledger does not judge it. */
export async function plainKnexTransaction(side: ISide, random: Random): Promise<void> {
  const refused = random.chance(0.35) ? 1 : -1
  const rows = Array.from({ length: random.int(3, 10) }, (_value, seq) => ({
    op: 'plain',
    seq,
    num: numOf(seq),
    val: seq === refused ? REFUSED_VALUE : 'plain',
  }))
  await side.plainTransaction!((trx, table) => Promise.all(rows.map((row) => trx(table).insert(row)))).catch(() => undefined)
}

export const OPERATIONS: Record<string, { run: TOperation; weight: number }> = {
  transaction: { run: transaction, weight: 16 },
  nested: { run: nested, weight: 14 },
  streamInTransaction: { run: streamInTransaction, weight: 12 },
  stream: { run: stream, weight: 10 },
  bulkInsert: { run: bulkInsert, weight: 14 },
  largeInsertMany: { run: largeInsertMany, weight: 7 },
  lock: { run: lock, weight: 18 },
  changes: { run: changes, weight: 8 },
  singleCalls: { run: singleCalls, weight: 8 },
  copyFromStream: { run: copyFromStream, weight: 3 },
  snapshot: { run: snapshot, weight: 3 },
}

/** The weights of the operations that can run with these options. */
export function weightsFor(options: { database: TDatabase; hasSingleCalls: boolean; only?: string[] }): Record<string, number> {
  const { database, hasSingleCalls, only = Object.keys(OPERATIONS) } = options
  const impossible = [database === 'mssql' && 'snapshot', !hasSingleCalls && 'changes', !hasSingleCalls && 'singleCalls']
  return Object.fromEntries(only.filter((name) => !impossible.includes(name)).map((name) => [name, OPERATIONS[name].weight]))
}
