# Utilities

Small functions and classes that the toolkit uses itself and that services need again and again: the numbers of a page, a deep copy, a flag from a text, a row for a slow stream. None of them needs a database.

| You want to | Use | Import from |
|---|---|---|
| Turn a page number into limit and offset | [`Paginator`](#paginator) | `@cleverjs/toolkit` |
| Copy an object with everything in it | [`Cloner`](#cloner) | `@cleverjs/toolkit` |
| Clean, test or search an object | [Object helpers](#object-helpers) | `@cleverjs/toolkit` or `/objects` |
| Read a flag from a text or a number | [`convertToBoolean`](#converttoboolean) | `@cleverjs/toolkit` |
| Test the type of an unknown value | [Type guards](#type-guards) | `@cleverjs/toolkit` |
| Write rows into a stream one by one | [`writeRow`](#writerow) | `@cleverjs/toolkit/streams` |
| Look at the first row of a stream | [`peekAndReplayStream`](#peekandreplaystream) | `@cleverjs/toolkit` or `/streams` |
| Describe a class or its data in a type | [Types](#types) | `@cleverjs/toolkit` |

The entries `/objects` and `/streams` load no other package. `@cleverjs/toolkit` needs `@cleverjs/condition-builder`.

## Paginator

`Paginator` says which page of a list you want. The read methods of a repository take it as `paginator`. To get a page together with the total number of rows, see [One page of a list](repositories.md#one-page-of-a-list).

```typescript
import { Paginator } from '@cleverjs/toolkit'

const paginator = new Paginator({ page: 3, perPage: 25 })

paginator.getLimit() // 25
paginator.getOffset() // 50

paginator.setTotal(120)
paginator.getPageCount() // 5
```

| Option | Default | Meaning |
|---|---|---|
| `page` | `1` | Number of the page. The first page is 1 |
| `perPage` | `10` | Rows on one page |
| `skipTotal` | `false` | `listWithPagination()` does not count the rows. This saves a query when nobody shows the total |

| Method | Returns |
|---|---|
| `getPage()`, `getPerPage()` | The options |
| `getLimit()` | The same as `getPerPage()` |
| `getOffset()` | The number of rows before the page |
| `getTotal()` | The total, `0` until somebody sets it |
| `setTotal(total)` | Nothing. It stores the total, and a negative number as `0` |
| `getPageCount()` | The number of pages, `0` while the total is `0` |
| `isSkipTotal()` | The option `skipTotal` |

The page and its size cannot be changed after the constructor. Only the total can.

### Check the numbers of a request first

The constructor raises a `page` or `perPage` below 1 to 1. It checks nothing else:

- **There is no upper limit.** A request with `perPage=1000000` reads a million rows.
- **`NaN` stays `NaN`.** With such a `perPage`, `KnexRepository` sends the query without a limit and reads the whole table.

So check values that come from outside before you pass them on:

```typescript
function toPageNumber(value: unknown, fallback: number, max: number): number {
  const number = Number(value ?? fallback)
  return Number.isInteger(number) ? Math.min(number, max) : fallback
}

function paginatorOf(query: { page?: string; perPage?: string }): Paginator {
  return new Paginator({
    page: toPageNumber(query.page, 1, 100_000),
    perPage: toPageNumber(query.perPage, 25, 200),
  })
}
```

## Cloner

`Cloner` makes a deep copy: a change to the copy does not reach the original.

```typescript
import { Cloner } from '@cleverjs/toolkit'

const order = { id: 1, placedAt: new Date(), tags: new Set(['new']) }
const copy = Cloner.getInstance().clone(order)
copy.tags.add('paid') // order.tags stays as it was
```

`Cloner.getInstance()` returns one instance for the whole process. It copies with `structuredClone()` of Node.js.

### Choose how to copy

The way of copying is a strategy. Pass another one to a `Cloner` of your own:

```typescript
import { Cloner, JSONCloner } from '@cleverjs/toolkit'

const jsonCloner = new Cloner(new JSONCloner())
```

`StructuredCloner` is the default. `JSONCloner` writes the object as JSON, reads it again and restores the `Date` and `Buffer` values in it. Take it when a `Buffer` must stay a `Buffer`, or when fields with functions should be left out and not fail.

| Value in the object | `StructuredCloner` | `JSONCloner` |
|---|---|---|
| `Date` | kept | kept; an invalid one becomes 1970-01-01 |
| `Buffer` | becomes a `Uint8Array` | kept |
| `Map`, `Set` | kept | becomes `{}` |
| `undefined` in a field | kept | the field is left out |
| `NaN` | kept | becomes `null` |
| Function in a field | throws | the field is left out |
| `BigInt` | kept | throws |
| Object that contains itself | kept | throws |
| Instance of a class | plain object without methods | plain object without methods |

`JSONCloner` restores a `Date` or a `Buffer` only inside an object or an array. A `Date` that you pass itself comes back as a text.

For a strategy of your own, implement `ICloner` with its one method `clone(data)`. Do not call `setCloner()` on the shared instance. It is deprecated, because it changes the copies of all other code in the process.

`clone()` throws for a function, a stream, a `WeakMap` and a `WeakSet`. `Cloner.isCloneable(value)` tells you this before the call. It looks only at the value itself, not at its fields, so `clone()` can still throw after `true`.

### Let a class copy itself

A copied instance loses its class and its methods. To keep them, implement `ICloneable`. `Cloner` then calls the `clone()` of your class:

```typescript
import { CLONEABLE, Cloner, ICloneable } from '@cleverjs/toolkit'

class Money implements ICloneable {
  readonly [CLONEABLE] = true

  constructor(
    readonly amount: number,
    readonly currency: string
  ) {}

  clone(): this {
    return new Money(this.amount, this.currency) as this
  }
}

const price = Cloner.getInstance().clone(new Money(10, 'EUR')) // a Money, with its methods
```

- **The mark `[CLONEABLE] = true` is required.** A method named `clone` alone is ignored, because in other libraries, such as the query builder of Knex, it means something else.
- **Only the object you pass is asked.** A `Money` in a field of another object is copied as plain data and loses its methods. The outer class must copy such fields in its own `clone()`.

## Object helpers

```typescript
import { getKeyByValue, intersect, isEmptyObject, isPlainObject, removeNullish, removeUndefined } from '@cleverjs/toolkit/objects'
```

### `removeNullish(object)`

Returns a new object without the fields that are `null` or `undefined`. Other empty values, such as `''`, `0` and `false`, stay. It looks at the first level only.

```typescript
removeNullish({ a: 1, b: null, c: undefined, d: '' }) // { a: 1, d: '' }
```

### `removeUndefined(object)`

Returns a new object without the fields that are `undefined`. A `null` stays. It looks at the first level only.

```typescript
removeUndefined({ a: 1, b: null, c: undefined }) // { a: 1, b: null }
```

### `isEmptyObject(object)`

Returns `true` when an object holds no value at any depth. `null`, `undefined`, `{}` and `[]` count as no value. Everything else counts as a value: `0`, `''`, `false`, and an instance of a class, such as a `Date` or a `Map`.

```typescript
isEmptyObject({ a: null, b: { c: [] } }) // true
isEmptyObject({ a: 0 }) // false
isEmptyObject({ a: new Date() }) // false
```

Pass a plain object or an array. For `null` and `undefined` the result is `true`.

### `isPlainObject(value)`

Returns `true` for an object made with `{}` or `Object.create(null)`, and `false` for `null`, an array and an instance of a class. TypeScript then treats the value as `Record<string, unknown>`.

```typescript
isPlainObject({ a: 1 }) // true
isPlainObject(new Date()) // false
isPlainObject([]) // false
```

### `getKeyByValue(object, value)`

Returns the first key that holds the value, or `null`. It compares with `===`. Use it to get the name of an enum member:

```typescript
enum Status {
  Active = 1,
  Closed = 2,
}

getKeyByValue(Status, 2) // 'Closed'
getKeyByValue(Status, 3) // null
```

### `intersect(setA, setB)`

Returns a new `Set` with the items that are in both sets, in the order of the first one. The type of the result is `Set<any>`.

```typescript
intersect(new Set([1, 2]), new Set([2, 3])) // Set { 2 }
```

## convertToBoolean

`convertToBoolean(value)` reads a flag that arrives as a text or a number, for example from an environment variable or an import file. In plain JavaScript the text `'false'` counts as true. This function reads it as `false`.

| Value | Result |
|---|---|
| `true`, `1`, `'yes'`, `'y'`, `'true'`, `'t'`, `'1'` | `true` |
| `false`, `0`, `'no'`, `'n'`, `'false'`, `'f'`, `'0'`, `'null'`, `'undefined'` | `false` |
| `null`, `undefined` | `false` |
| Anything else | throws an `Error` |

Capital letters and spaces around a text do not matter. A text that is empty throws too, and so do `'on'` and `'off'`. So a variable that is set to nothing (`FLAG=`) fails, and one that is not set at all gives `false`.

## Type guards

Each function returns a boolean and tells TypeScript the type of the value.

| Function | Returns `true` when |
|---|---|
| `isInstanceOf<T>(value, 'name')` | the value is an object with the property `name`, its own or an inherited one |
| `isInstanceOf<T>(value, test)` | your function `test(value)` returns `true` |
| `isInstanceOfByCondition<T>(value, test)` | the same as the line above |
| `isExactInstanceOf(value, SomeClass)` | the value is an instance of this class, and not of a subclass |

```typescript
import { isExactInstanceOf, isInstanceOf } from '@cleverjs/toolkit'

interface ICircle {
  radius: number
}

function area(shape: unknown): number {
  return isInstanceOf<ICircle>(shape, 'radius') ? Math.PI * shape.radius ** 2 : 0
}

isExactInstanceOf(new TypeError('x'), TypeError) // true
isExactInstanceOf(new TypeError('x'), Error) // false
```

With a property name, only the presence of the property is checked. TypeScript believes the rest of `T` without a check, so do not use it to validate data from outside. Your own `test` function gets every value, `null` included.

## writeRow

`writeRow(stream, row)` writes one row into a writable stream and waits until the stream can take the next one. Without such a wait, rows for a slow consumer pile up in memory. When the stream is closed or has failed, the call rejects, so your loop stops at that row.

This example sends orders as CSV and leaves some of them out:

```typescript
import { writeRow } from '@cleverjs/toolkit/streams'
import { PassThrough, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

interface IOrder {
  id: number
  total: number
}

async function writeOrders(output: PassThrough, orders: AsyncIterable<IOrder>): Promise<void> {
  try {
    await writeRow(output, 'id;total\n')
    for await (const order of orders) {
      if (order.total > 0) {
        await writeRow(output, `${order.id};${order.total}\n`)
      }
    }
    output.end()
  } catch (error) {
    output.destroy(error as Error)
  }
}

async function sendOrders(orders: AsyncIterable<IOrder>, response: Writable): Promise<void> {
  const output = new PassThrough()
  void writeOrders(output, orders) // not awaited: it ends only when somebody reads
  await pipeline(output, response) // closes `output` when the client leaves
}
```

If you only move rows from one stream into another, use `pipeline(rows, stream)` alone. It waits, stops and closes the source by itself. `writeRow()` is for code that writes row by row inside its own logic.

### Rules for writeRow

- **Await every call.** The wait is in the returned promise.
- **Join your stream to its consumer with `pipeline()`, not with `.pipe()`.** `.pipe()` does not close your stream when the consumer leaves or fails. `writeRow()` then notices it only after the time limit below.
- **End or destroy the stream yourself,** as the example does. `writeRow()` does neither, also when it rejects.
- **The stream needs an `error` listener.** A write can fail after its call has resolved, and an error without a listener stops the process. `pipeline()` on the reading side is such a listener.
- **Do not wait by hand with `once(stream, 'drain')` or `stream.once('drain', …)`.** When the stream is closed during the wait, `drain` never comes, and the code waits for ever.

### When writeRow rejects

| Error | Meaning |
|---|---|
| The error of the stream | The stream failed |
| Code `ERR_STREAM_PREMATURE_CLOSE` | The stream was closed without an error, for example because the client left |
| Code `ERR_STREAM_WRITE_AFTER_END` | The stream was ended |
| Code `ERR_STREAM_IDLE` | The stream took no row for 5 minutes |
| Another error of Node.js, such as `ERR_INVALID_ARG_TYPE` | The stream cannot take this value, for example an object in a stream of bytes. The stream stays usable |

Change the time limit with `writeRow(stream, row, { idleMs })`. It is a whole number of milliseconds from 1 to 2,147,483,647, and it counts the wait of one call.

In two rare cases `writeRow()` cannot see at once that the stream has ended, and only the time limit stops it. One is a stream made with `emitClose: false` that is destroyed without an error during the wait. The other is an HTTP/2 response of the compatibility API of Node.js whose client left between two rows.

## peekAndReplayStream

`peekAndReplayStream(stream)` reads the first item of a stream and gives you a new stream with all items, the first one included. Use it when the first row decides what you do with the rest. Here the names of the CSV columns come from the first row:

```typescript
import { peekAndReplayStream } from '@cleverjs/toolkit/streams'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

async function toCsv(rows: Readable, file: NodeJS.WritableStream): Promise<void> {
  const { first, replayStream } = await peekAndReplayStream<Record<string, unknown>>(rows)
  const columns = Object.keys(first)

  await pipeline(
    replayStream,
    async function* (source: AsyncIterable<Record<string, unknown>>) {
      yield `${columns.join(';')}\n`
      for await (const row of source) {
        yield `${columns.map((column) => String(row[column])).join(';')}\n`
      }
    },
    file
  )
}
```

- **An empty stream rejects** with an `Error` whose message is `Stream is empty`. It has no code. Catch it when an empty result is normal for you.
- **From now on, use only `replayStream`.** The function reads the original stream itself, and rows you take from there are lost.
- **Read `replayStream` to its end or destroy it.** It keeps the original stream open, and with it a database connection if the rows come from one. Destroying it also destroys the original. It has no time limit of its own.
- **An error of the original stream reaches you.** Before the first item the call rejects with it. Later, `replayStream` fails with it, even when you begin to read only after the error.

In a stream of bytes, the first item is a chunk of any size, not a line.

## Types

- **`TClass<T>`** is a class whose instances are of type `T`. Use it for a parameter that takes a class: `create(type: TClass<T>): T`.
- **`PropertySchema<T>`** is `T` without its methods. The update methods of a repository take `Partial<PropertySchema<T>>`, so you pass the changed fields and no methods.
