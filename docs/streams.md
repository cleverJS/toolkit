# Streams

`findAll()` holds the whole result in memory. For an export, a report or a copy of many rows that can be too much. A stream gives the rows one by one and holds only a small part of them:

```typescript
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

async function* toLines(rows: AsyncIterable<unknown>) {
  for await (const row of rows) yield `${JSON.stringify(row)}\n`
}

const orders = orderRepo.stream({ condition, sort: { id: 'asc' } })
await pipeline(orders, toLines, createWriteStream(path))
```

Each stream takes one database connection until its last row is read. Most rules on this page follow from that.

The **scope** in the examples is the object that gives repositories their connection and opens [transactions](transactions.md): `MikroConnectionScope` or `KnexConnectionScope`. A repository that was built on it joins its open transaction by itself. `condition` is a filter as in [Repositories](repositories.md#conditions-sort-and-select).

- [Choose how to read](#choose-how-to-read)
- [Stream one table](#stream-one-table)
- [Stream a query of your own](#stream-a-query-of-your-own)
- [Read it to the end, or stop it](#read-it-to-the-end-or-stop-it)
- [Read other tables beside a stream](#read-other-tables-beside-a-stream)
- [Send the rows over HTTP](#send-the-rows-over-http)
- [Streams inside a transaction](#streams-inside-a-transaction)
- [Write a report whose parts agree](#write-a-report-whose-parts-agree)
- [Read a very large result](#read-a-very-large-result)
- [Which moment the rows show](#which-moment-the-rows-show)
- [Limits of the query](#limits-of-the-query)
- [Other databases](#other-databases)
- [Errors of a stream](#errors-of-a-stream)

## Choose how to read

| Use | When |
|---|---|
| [`repository.stream()`](#stream-one-table) | you need rows of one table, and the read takes up to about a minute |
| [`scope.stream()`](#stream-a-query-of-your-own) | you need the rows of a query of your own, and the read takes up to about a minute |
| [Parts by the last key](#read-a-very-large-result) | the read takes longer, must go on after a restart, or a client asks for part after part |
| [A copy of the result](#a-copy-of-the-result) | all rows must show one moment for a longer time, or a slow client downloads everything |

"The read" includes what you do with the rows. A slow client makes it long, also when the query is fast.

Three cases have a recipe of their own:

- To send the rows to a client, see [Send the rows over HTTP](#send-the-rows-over-http).
- If a total and its rows must agree, see [Write a report whose parts agree](#write-a-report-whose-parts-agree).
- To write the rows into another table, see [Read and write at the same time](bulk-insert.md#read-and-write-at-the-same-time).

## Stream one table

`repository.stream(payload, options)` takes `condition`, `sort`, `paginator` and `select`, as [`findPartial()`](repositories.md#conditions-sort-and-select) does. It returns the stream at once, without `await`:

```typescript
for await (const order of orderRepo.stream<IOrder>({ condition, sort: { id: 'asc' } })) {
  await publish(order)
}
```

- **Every error of the query comes while you read.** The call itself throws only for a wrong argument, for example a `paginator` without a `sort`, or when a [transaction](#streams-inside-a-transaction) refuses it.
- **The rows have the domain names, but the values of the driver.** On PostgreSQL a `numeric` is a text, and with MikroORM a time is a text too, not a `Date`. [What a row holds](complex-reads.md) has the table. `IOrder` in `stream<IOrder>()` is your promise, not a check.
- **A row for which the mapper returns nothing is left out,** without an error. So a mapper that returns `undefined` for a row it does not know makes the result shorter.
- **`MikroRepository.stream()` goes past the ORM.** A relation is its key, and custom types do not convert the values. Of a key with several columns, the relation holds only the first part. The plain fields of the entity on the same columns have all parts.
- **`MikroRepository.stream()` needs the adapter for Kysely** for a `condition`: `registry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: 'postgres' }))`. The other methods use the one for MikroORM. [Create the repository](repositories.md#create-the-repository) shows both.

> [!WARNING]
> `MikroRepository.stream()` does not apply the filters of MikroORM, also not those that are on by default. `findAll()` and `count()` do. So where such a filter hides deleted rows, or the rows of another tenant, the stream returns them. Put the filter into the `condition` of every stream. With single-table inheritance, the stream returns the rows of the other classes too. Add the column of the type to the `condition` there.

## Stream a query of your own

`scope.stream(query, options)` reads the rows of one [complex query](complex-reads.md). Both scopes have it, on PostgreSQL and SQL Server. This is the reader of that page with one more method:

```typescript
export class OrderTotalsReader {
  public constructor(private readonly scope: MikroConnectionScope) {}

  public export() {
    return this.scope.stream(this.totals().selectAll().orderBy('name').orderBy('id'))
  }

  private totals() {
    // the Kysely query, see "Complex reads"
  }
}
```

With `KnexConnectionScope` the method is the same, with a Knex query:

```typescript
public export() {
  return this.scope.stream<ICustomerTotal>(this.totals().orderBy(['name', 'id']))
}
```

- **Await the call, not the query.** `scope.stream()` returns a promise of the stream. A Knex query that you await yourself has already read all rows.
- **The call resolves when the first row is there,** or when the result is empty. An error before that rejects the call. An error after that ends the stream with this error.
- **Which queries it takes:** a Kysely select or a raw `` sql`…` `` with `MikroConnectionScope`, a Knex select or `knex.raw()` with `KnexConnectionScope`. A raw query needs its row type: `` sql<IRow>`…` `` or `scope.stream<IRow>(knex.raw('…'))`. [Limits of the query](#limits-of-the-query) lists what the query must not contain.
- **It needs no transaction.** One query is complete in itself. Open a transaction only when several reads must agree, or when the query needs what the transaction has written.
- **With MikroORM on SQL Server, give a time as text and not as a `Date`,** such as `'2026-07-01T10:00:00.003'`. Kysely sends a `Date` as the type `datetime`, which rounds it by up to 2 ms. Your query, streamed or not, can then miss rows of a `datetime2` column. `repository.stream()` does this for you.
- **With MikroORM on PostgreSQL, do the same for a `timestamp` column** when the service does not run in UTC. MikroORM stores the time in UTC, but Kysely sends a `Date` in the time zone of the process, and this column keeps no zone. So your query looks for another time and misses the rows. Give `date.toISOString()` in place of the `Date`. A `timestamptz` column has no such problem, and `repository.stream()` finds the right rows in both.
- **The filters of MikroORM do not apply to your query,** also not those that are on by default. Write them into the query. The warning in [Stream one table](#stream-one-table) says what they can hide.

`stream()` is not part of `IConnectionScope`. Type the scope as the class, as here, or as `Pick<MikroConnectionScope, 'getConnection' | 'stream'>`.

## Read it to the end, or stop it

These rules hold for both kinds of stream.

- **Read with `for await` or `pipeline()`.** Both report an error of the stream. With `.pipe()` or a bare `on('data')`, your code does not learn that the read failed, and a short result looks complete.
- **To stop early,** leave the `for await` loop with `break`, or call `destroy()` on the stream. The toolkit ends the query on the server, and the connection goes back to the pool.
- **A stream that you make and do not read keeps its connection.** If your code can fail between the call and the read, call `destroy()` in a `finally`. A stream that fails while nobody reads it does not end the process.
- **After 5 minutes in which nobody takes a row, the stream fails** with the code `ERR_STREAM_IDLE` and gives the connection back. A result without rows ends without an error instead. Time in which the database is slow does not count. Set another limit in milliseconds, for both kinds: `scope.stream(query, { idleMs: 30_000 })`. It is a whole number from 1 to 2,147,483,647. The limit cannot be switched off.
- **A repository call between two rows takes a second connection.** See [Read other tables beside a stream](#read-other-tables-beside-a-stream). Inside a transaction it is [refused](#streams-inside-a-transaction).
- **Do not stream columns of several megabytes.** The toolkit reads ahead, at most about 1,500 rows, or 2,500 with Knex on SQL Server. The limit counts rows, not bytes.
- **A stream cannot go on after an error.** Run the query again from the first row, or [read in parts](#read-a-very-large-result).

## Read other tables beside a stream

An export often needs values of another table, such as the name of the customer of each order. If a join can give them, write one [query of your own](#stream-a-query-of-your-own) and stream that. Otherwise do not ask for each row. Take the rows in batches with [`inBatches()`](utilities.md#inbatches), and ask once for each batch:

```typescript
import { ConditionBuilder } from '@cleverjs/condition-builder'
import { inBatches } from '@cleverjs/toolkit/streams'

async function* withCustomers(orders: AsyncIterable<IOrder>) {
  for await (const batch of inBatches(orders, 500)) {
    const ids = [...new Set(batch.map((order) => order.customerId))]
    const customers = await customerRepo.findAll({ condition: ConditionBuilder.create({ id: { $in: ids } }).build() })
    const names = new Map(customers.map(({ id, name }) => [id, name]))
    for (const order of batch) {
      yield { ...order, customerName: names.get(order.customerId) ?? null }
    }
  }
}

const orders = orderRepo.stream<IOrder>({ condition, sort: { id: 'asc' } })
await pipeline(orders, withCustomers, toLines, createWriteStream(path))
```

- **Each lookup takes a second connection,** because the stream keeps the first one. When streams hold the whole pool, each of them waits for a connection of the others. So limit how many run at a time with [`StreamLimit`](utilities.md#choose-the-number), to at most half of the pool.
- **This does not work inside a transaction.** The lookup is refused there with `ERR_STREAM_OPEN`. Read the other table before the stream, or use a join.
- **On SQL Server, keep a batch below 2,000 rows.** Each id is one parameter, and a query takes about 2,100.
- **The lookup shows a later moment than the stream.** A customer can be renamed or deleted in between, so handle a missing one.

## Send the rows over HTTP

The service returns the stream. The controller sends it and knows nothing of the database. `toLines` is the function from the first example:

```typescript
import { ServerResponse } from 'node:http'
import { pipeline } from 'node:stream'

async function sendTotals(response: ServerResponse) {
  const rows = await reader.export() // an error here can still become a 400 or a 503
  response.setHeader('Content-Type', 'application/x-ndjson')
  pipeline(rows, toLines, response, (error) => {
    if (error) logger.warn(error) // the answer has begun, so its status cannot change any more
  })
}
```

- **An error in the middle breaks the answer off.** `pipeline()` closes the connection to the client. So the client sees a broken download, not a file that looks whole.
- **A client that leaves stops the query.** The callback then gets the code `ERR_STREAM_PREMATURE_CLOSE`.
- **NestJS on Express:** take the response with `@Res()` and use the code above. Do not return a `StreamableFile`. In a test with NestJS 11, a stream that failed midway gave an answer that looked whole, and a client that left did not stop the stream.
- **Limit the size of an export, or the number of exports at a time.** Each client holds one connection as long as it reads. Many slow clients can take the whole pool. [`StreamLimit`](utilities.md#streamlimit) counts the exports and refuses one too many: `await exportLimit.openAsync(() => reader.export())`.

With NestJS on Fastify, versions 11 and 12, a `StreamableFile` does both right. It takes a stream of text, so turn the rows into lines with a `Transform` from `node:stream`:

```typescript
const lines = new Transform({
  writableObjectMode: true,
  transform: (row, _encoding, done) => done(null, `${JSON.stringify(row)}\n`),
})
return new StreamableFile(pipeline(await reader.export(), lines, () => undefined))
```

## Streams inside a transaction

A stream made inside `scope.transaction()` reads on the connection of the transaction. So it sees what the transaction has written. But the transaction has only this one connection, and it is busy until the stream ends.

**While a stream of a transaction is open, do nothing else in that transaction.** Every other call is refused at once with the code `ERR_STREAM_OPEN`. Put the other calls before or after the stream:

```typescript
await scope.transaction(async () => {
  const total = await orderRepo.count(condition) // before the stream
  const orders = orderRepo.stream({ condition, sort: { id: 'asc' } })
  await pipeline(orders, toLines, createWriteStream(path)) // no other call here
  await reportRepo.insert({ path, total }) // after the stream
})
```

Without the refusal, such code would work with ten rows and hang with ten thousand.

With MikroORM, `total` can be lower than the number of rows in the file: `count()` applies the filters of MikroORM, and `stream()` does not. Put such a filter into `condition`, as the warning in [Stream one table](#stream-one-table) says.

- **Every kind of call is refused:** repository methods, `bulkInsert()` (also of that very stream), `scope.lock()`, a second stream and a nested transaction. While a nested transaction is open, a stream of the outer one is refused too.
- **A stream is open from the call that makes it,** also when nobody has read it yet. An empty one must be read or stopped too. After the end of the read, `break` or `destroy()`, the next call works.
- **To change something for each row,** read the rows into an array first. When there are too many for that, work through them [in parts](#read-a-very-large-result), each part in a transaction of its own. Often one `UPDATE … FROM` or `INSERT … SELECT` does it without a stream.
- **Stop the stream itself, not something built on it.** After `break` on `rows.map()` or on the result of `pipeline(rows, transform, callback)`, Node.js ends `rows` a moment later. The next call can still be refused, so call `rows.destroy()` first.
- **The stream ends with the callback.** Code that still reads it afterwards gets an error. So do not return a stream from `scope.transaction()`.
- **Await `scope.stream()`.** If the callback returns before the stream has begun, the stream is refused and the transaction rolls back.

### After an error

- **An error of the query makes the transaction [rollback-only](transactions.md#rollback-only),** also when you catch it. This includes an error in rows that were read ahead before you stopped the stream.
- **These errors do not:** `ERR_STREAM_OPEN`, `ERR_STREAM_IDLE` and an error of the mapper that makes the domain objects. If you catch one, the transaction goes on and can commit.
- **A refused call has sent nothing.** One case is different: a call that you did not await and that was already running when the stream was made, such as a large `insertMany()`. If it has written something and its next statement is refused, the transaction rolls back.

### Raw queries beside a stream

- **Only Knex on SQL Server refuses a raw query** through `scope.getConnection()`. Look at `error.code` there, because Knex puts the SQL text before the message.
- **Everywhere else the toolkit does not see it.** The query runs between the rows. If it fails on PostgreSQL, the whole transaction is lost, also when you catch the error. The same holds for a nested transaction that you open with Knex or MikroORM itself.
- **A stream of `knex.raw()` on SQL Server is read to its last row, also when you stop it early.** The raw text may write, and a cancelled write would be undone. Only when the callback throws is it cancelled.

## Write a report whose parts agree

A total and the rows it counts are two queries. Between them another request can change the data. Read both in one transaction with an isolation level that shows one moment. Collect the report in a file, and send the file after the transaction:

```typescript
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'

async function sendReport(condition: Condition, response: ServerResponse) {
  const folder = await mkdtemp(join(tmpdir(), 'report-'))
  const path = join(folder, 'orders.ndjson')
  try {
    await scope.transaction(
      async () => {
        const total = await orderRepo.count(condition)
        const orders = orderRepo.stream({ condition, sort: { id: 'asc' } })
        const report = async function* (rows: AsyncIterable<unknown>) {
          yield `${JSON.stringify({ total })}\n`
          yield* toLines(rows)
        }
        await pipeline(orders, report, createWriteStream(path))
      },
      { isolationLevel: 'repeatable read' } // on SQL Server: 'serializable'
    )
    await pipeline(createReadStream(path), response)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
```

- **With MikroORM, put the filters of the entity into `condition`.** `count()` applies them, and `stream()` does not. So without this, the total can be lower than the number of rows. See the warning in [Stream one table](#stream-one-table).
- **Do not send the HTTP answer inside the transaction.** The download speed of the client would decide how long the transaction stays open.
- **On SQL Server, use `serializable`.** `repeatable read` is no snapshot there: new rows can still appear. With `serializable`, writers wait until the report is written.
- **Remove the file, also after an error,** as the `finally` does. A small report can be collected in memory instead.

## Read a very large result

A stream keeps its connection until the last row is taken, and after an error it starts again from the first row. For a long read, use one of these two ways.

### Parts by the last key

Read a limited number of rows sorted by a unique key. Then ask for the rows after the last key you have. Between two parts nothing is kept: no connection, no transaction, no cursor. Any instance of the service can go on from the last key.

```typescript
import { Condition, ConditionBuilder } from '@cleverjs/condition-builder'
import { IRepository, Paginator } from '@cleverjs/toolkit'

const PART = 10_000

async function* allOrders(orders: IRepository<IOrder, 'id'>, filter: Condition, after?: number): AsyncGenerator<IOrder> {
  let last = after
  for (;;) {
    const part: IOrder[] = await orders.findAll({
      condition: last === undefined ? filter : { $and: [filter, ConditionBuilder.create({ id: { $gt: last } }).build()] },
      sort: { id: 'asc' },
      paginator: new Paginator({ perPage: PART }),
    })
    yield* part
    if (part.length < PART) return
    last = part[part.length - 1].id
  }
}
```

**To go on after a restart,** save the `id` of the last row that you have finished, and pass it as `after`. Save it together with the result of that row, or make the work safe to repeat. Otherwise a crash between the two repeats or skips a row.

- **The parts do not show one moment.** Rows can change between two parts. With a key that never changes, every row that exists the whole time comes exactly once. With a sort by a value that changes, a row can be missed or come twice.
- **The key must be unique.** Usually it is the primary key. For a report it is the columns of its `GROUP BY`. If no set of columns is unique, use a stream or a copy.
- **Join the filter and the key with `$and`,** as here. `ConditionBuilder.from(filter).where(…)` adds the key to the outer group of the filter. When that group is an `$or`, the key no longer limits the rows, and the same part can come for ever.
- **Do not use `OFFSET` for this.** Each part reads all rows before it again, and one deleted row makes it skip another.
- **Call it outside a transaction,** or the connection stays taken for the whole read.
- **When the key goes to a client,** check what comes back. Apply the filter and the access rights again in each request.

To sort by something else, add the primary key as the last column and compare all columns. That needs a [query of your own](complex-reads.md):

```sql
where name >= :name and (name > :name or id > :id)
order by name, id
```

Three kinds of keys lose rows without an error:

- **A time as a JavaScript `Date`.** It has milliseconds, and the column often has more. The read can skip rows or repeat the same part for ever. Take the value as text from the database.
- **`NULL` in a sort column.** `>` never matches it. Sort nulls last, and write a second condition for them.
- **`varchar` on SQL Server.** The driver sends text as `nvarchar`, which can sort in another order, for example with hyphens. Write `cast(? as varchar(n))` with the length of the column. It also lets SQL Server use the index.

### A copy of the result

Read everything in one statement into a file, or into a table with a row number, and give it out from there. The copy shows one moment, and a slow client no longer holds a connection. On SQL Server, first read [Which moment the rows show](#which-moment-the-rows-show).

- **Remove the copy later,** also after a crash of the service.
- **If several queries must show the same moment,** run them in one transaction, as in [the report](#write-a-report-whose-parts-agree). On SQL Server keep that read short, because `serializable` makes writers wait.

## Which moment the rows show

This matters when others write to the table during the read.

| | One stream shows |
|---|---|
| PostgreSQL | one moment |
| SQL Server, Knex, `READ_COMMITTED_SNAPSHOT` on | one moment |
| SQL Server, Knex, `READ_COMMITTED_SNAPSHOT` off | no single moment |
| SQL Server, MikroORM | no single moment, whatever that setting is |

**No single moment** means more than newer values. When another request changes the column you sort by, a row can be missing from the stream or come twice, and the number of rows can still look right. When every row must come exactly once, read in a `serializable` transaction. It shows one moment with both libraries.

`READ_COMMITTED_SNAPSHOT` is a setting of the database. This query shows it: `select is_read_committed_snapshot_on from sys.databases where name = db_name()`. It is off unless somebody has turned it on. It changes how every query of the database reads, so ask the owner of the database before you turn it on.

A slow reader has a price for the others:

- **Knex on SQL Server with `READ_COMMITTED_SNAPSHOT` off:** while the reader rests, SQL Server keeps some rows locked, and a writer of these rows waits. Turn the setting on, choose a shorter `idleMs`, or write the rows to a file first.
- **PostgreSQL:** the toolkit reads through a cursor, and a cursor needs a transaction. So the server keeps old row versions until the stream ends. The session is `idle in transaction` between two reads. If the server sets `idle_in_transaction_session_timeout`, it can end a slow stream.

## Limits of the query

**The query must be one select, and it must not write.** The results of breaking this rule are hard to see:

- With `knex.raw()` on SQL Server outside a transaction, stopping the stream cancels the query. What it has written is undone, and no error says so.
- On PostgreSQL, the rows of a second statement in a raw query can be lost without an error.

**MikroORM on SQL Server** reads through a server cursor, which has limits of its own:

- It refuses a second statement, `for json`, `for xml`, `select … into`, `declare` and more than 2,094 parameters.
- A result column named `ROWSTAT` is lost without an error.

**Settings on the query itself have no effect:**

- **Plugins of Kysely** added with `.withPlugin()` or `em.getKysely({ columnNamingStrategy })` do not change the rows. They have the names and values of the database.
- **`.timeout()` and `.options()` of a Knex query** are ignored. The request timeout of the SQL Server driver still counts the time until the first row. By default it is 15 seconds with Knex and 60 seconds with MikroORM.

## Other databases

On a database that is not PostgreSQL or SQL Server, such as MySQL or SQLite, `scope.stream()` throws an error. `repository.stream()` works, but it uses the stream of the library. In a transaction, stopping it early reads all the other rows first.

## Errors of a stream

| `code` or class | What happened |
|---|---|
| `ERR_STREAM_IDLE` | nobody took a row for `idleMs` |
| `ERR_STREAM_OPEN` | another call of the transaction while a stream is open, or a stream while a nested transaction is open |
| `ERR_STREAM_PREMATURE_CLOSE` | the stream was destroyed while something still read it. This code comes from Node.js |
| [`TransactionRolledBackError`](transactions.md#rollback-only) | the transaction had already failed, so the stream was not started |
| no code, `The transaction ended before this stream was read to its end` | the callback returned or threw while the stream was open |
| no code, `This transaction has ended, so this call was not sent` | `scope.stream()` was not awaited, or with Knex the stream was asked for after the end |
| the error of the driver | the query failed, or the connection was lost |

Why streams work this way is written down in three decisions: [a stream without a transaction](adr/0002-stream-of-one-query-without-a-transaction.md), [our own reader](adr/0003-streams-read-with-our-own-reader.md) and [an early stop ends the query](adr/0004-early-stop-ends-the-query.md).
