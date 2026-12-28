import { ConditionBuilder } from '@cleverjs/condition-builder'
import { pipeline, Readable, Transform } from 'node:stream'

import { drain, settledWithin } from './calls'
import { INote, IRow, IStreamTarget } from './streamTargets'

export const AT_ONCE_MS = 1000

const theOnlyNote = ConditionBuilder.create().where({ text: 'before' }).build()

export const otherCalls: Record<string, (target: IStreamTarget) => Promise<unknown>> = {
  'findAll()': ({ notes }) => notes.findAll({}),
  'findOne()': ({ notes }) => notes.findOne(theOnlyNote),
  'findById()': ({ notes }) => notes.findById(1),
  'findPartial()': ({ notes }) => notes.findPartial({ select: ['text'] }),
  'count()': ({ notes }) => notes.count(),
  'insert()': ({ notes }) => notes.insert({ text: 'refused' }),
  'insertMany()': ({ notes }) => notes.insertMany([{ text: 'refused' }]),
  'updateOne()': ({ notes }) => notes.updateOne(theOnlyNote, { text: 'refused' }),
  'updateById()': ({ notes }) => notes.updateById(1, { text: 'refused' }),
  'update()': ({ notes }) => notes.update(theOnlyNote, { text: 'refused' }),
  'delete()': ({ notes }) => notes.delete(theOnlyNote),
  'deleteById()': ({ notes }) => notes.deleteById(1),
  'bulkInsert()': ({ notes }) => notes.bulkInsert(Readable.from([{ text: 'refused' }])),
  'scope.lock()': ({ scope }) => scope.lock('refused', { waitMs: 0 }),
  'a nested transaction': ({ scope, notes }) => scope.transaction(() => notes.insert({ text: 'refused' })),
  'scope.stream()': async ({ scope, select }) => drain(await scope.stream(select({ last: 1 }))),
  'repository.stream()': async ({ notes }) => drain(notes.stream({})),
}

export function codeOf(call: Promise<unknown>): Promise<string> {
  return settledWithin(AT_ONCE_MS, call).then(
    () => 'was sent',
    (error: Error & { code?: string }) => error.code ?? error.message
  )
}

export async function codesOf(target: IStreamTarget): Promise<Record<string, string>> {
  const codes: Record<string, string> = {}
  for (const [name, call] of Object.entries(otherCalls)) {
    codes[name] = await codeOf(call(target))
  }
  return codes
}

export function allRefusedWith(code: string): Record<string, string> {
  return Object.fromEntries(Object.keys(otherCalls).map((name) => [name, code]))
}

export function numberedNotes(prefix: string, count: number): { text: string }[] {
  return Array.from({ length: count }, (_value, index) => ({ text: `${prefix} ${index}` }))
}

export function toNote(): Transform {
  return new Transform({ objectMode: true, transform: ({ id }: IRow, _encoding, done) => done(null, { text: `row ${id}` }) })
}

export function asNotes(rows: Readable): Readable & AsyncIterable<INote> {
  return pipeline(rows, toNote(), () => undefined)
}
