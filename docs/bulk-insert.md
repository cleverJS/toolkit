# Bulk insert

An `INSERT` takes only a limited number of values, so many rows need many statements, and that is slow. `bulkInsert()` sends all rows to the database in one load instead. It uses the fast way that the database has for this: `COPY` on PostgreSQL and `BulkLoad` on SQL Server.

You give it a stream of rows, and it returns how many rows it wrote:

```typescript
import { Readable } from 'node:stream'

async function* prices() {
  for await (const line of fileRows) {
    yield { sku: line.sku, countryId: line.countryId, amount: line.amount }
  }
}

const count = await priceRepo.bulkInsert(Readable.from(prices()))
```

The stream you pass is called the **source** on this page. The insert reads it only as fast as the database takes the rows, so a large file does not have to fit into memory. For rows that are in an array already, pass `Readable.from(rows)`. For a text file or the body of a request, [`readLines()`](utilities.md#readlines) gives the lines one by one and limits their size. The rows have the domain names of the repository. [Repositories](repositories.md#create-the-repository) shows how to create one.

**On SQL Server, decide two things before the first large load:**

- **Triggers and constraints.** `BulkLoad` runs no `INSERT` trigger, and checks no foreign key and no `CHECK` constraint, [unless you turn them on](#bulkload-on-sql-server).
- **The timeout.** The request timeout of the driver counts the whole load: 15 seconds by default with Knex, 60 seconds with MikroORM. [Raise it or turn it off](#a-source-that-is-slow-or-stops) for a large file.

- [When to use it](#when-to-use-it)
- [What the rows must look like](#what-the-rows-must-look-like)
- [When an insert fails](#when-an-insert-fails)
- [Inside a transaction](#inside-a-transaction)
- [Read and write at the same time](#read-and-write-at-the-same-time)
- [A source that is slow or stops](#a-source-that-is-slow-or-stops)
- [What COPY and BulkLoad do not do](#what-copy-and-bulkload-do-not-do)
- [How many rows one INSERT takes](#how-many-rows-one-insert-takes)

## When to use it

Use `bulkInsert()` to load many rows into one table. Use something else in these cases:

- **You need the saved rows or their new ids:** [`insertMany()`](repositories.md#insert-many-rows), because `bulkInsert()` returns only a number.
- **You have fewer than about 10,000 rows, and they are in memory already:** `insertMany()`. It is simpler, and the difference in time is small. It keeps all rows in memory, so do not use it for a file of any size. We measured 1,000,000 rows with 5 columns on PostgreSQL: 10 s with `insertMany()`, and 1.9 s with `bulkInsert()`.
- **A custom type of a MikroORM entity must run,** for example one that encrypts: `insertMany()`.
- **`onCreate` of a MikroORM entity must run:** `insert()` for each row, in one transaction. `insertMany()` does not run `onCreate`. A column that `onCreate` would fill stays `NULL`, without an error when the column allows it.
- **The rows are in the same database already:** one SQL statement, `INSERT … SELECT`.

Both repositories use the fast way by default. Where it is not available, the rows go in **batches**: one `INSERT` for up to 1000 rows, then the next one. The difference is large, above all on SQL Server. These times were measured with `MikroRepository`, for 200,000 rows with 5 columns:

| Database | Fast way | In batches |
|---|---|---|
| PostgreSQL | 0.4 s with `COPY` | 1.7 s |
| SQL Server | 1.2 s with `BulkLoad` | about 40 s |

The fast way needs a few packages, and one line of configuration for MikroORM on SQL Server. [Fast bulk inserts](installation.md#fast-bulk-inserts) has the steps. This is what happens without them:

| Missing | `KnexRepository` | `MikroRepository` |
|---|---|---|
| `pg` or `pg-copy-streams` on PostgreSQL | fails, and the error names the package | inserts in batches |
| `tedious` on SQL Server | fails, and the error names the package | does not apply: `@mikro-orm/mssql` brings it |
| `onCreateConnection: allowBulkLoad` on SQL Server | does not apply | inserts in batches |

When `MikroRepository` inserts in batches for one of these reasons, it prints one warning per process. If an import takes much longer than the table above suggests, look for that warning first.

On every other database, both repositories insert in batches. The part of the toolkit that writes the rows is called a **strategy**. To choose another one or to set its options, see [Bulk insert strategies](bulk-insert-strategies.md).

## What the rows must look like

### The rows are ready

The `beforeInsert` hook of the repository and the mapper prepare each row. After that, `bulkInsert()` only writes it. It is a way to load rows, not to save entities. [ADR 0006](adr/0006-bulk-insert-writes-ready-rows.md) explains why.

- **Nothing of a MikroORM entity runs:** no `beforeCreate`, no `onCreate`, no default of the entity, no custom type that you wrote. Set fields such as `createdBy` in the [`beforeInsert` hook](repositories.md#repository-hooks). It runs for each row in the async context of the call, so it can read an `AsyncLocalStorage`.
- **A custom type that encrypts or hashes a field does not run either.** The value is stored in plain text, without an error. Encrypt it in the hook or the mapper, or use `insertMany()`.
- **One call fills one table.** Insert the parents first and give their keys: `{ user: 1, name: 'admin' }`. Never give a related object, not even one that you have loaded. The insert usually fails then. But when the key column holds text, the whole object can be stored in it as JSON.
- **A collection must be empty.** `MikroRepository` leaves an empty one out. One with items makes the insert fail, because the table has no column for it. An embeddable whose parts have columns of their own makes it fail too.
- **When a plain field and a relation share a column,** the plain field is stored, and the relation only where the field has no value. For a relation over several columns, give a plain field for each of its columns. Then these fields are stored, whatever the relation holds. When one of them has no value, or the entity has no such field, a key in the relation itself is refused with `ERR_BULK_INSERT_FIELDS`.

### All rows have the same fields

The first row decides which columns are loaded. A later row with a field too many or too few ends the insert, because its value would otherwise be lost without an error:

```typescript
await userRepo.bulkInsert(Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor' }]))
// ERR_BULK_INSERT_FIELDS: Row 2 of bulkInsert() has no field "city", which the first row has.
// Give every row the same fields, with null where there is no value.

await userRepo.bulkInsert(Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor', city: null }])) // saves both
```

The field counts, not its value: `{ name: 'Bor', city: undefined }` has the field `city`. The order of the fields does not matter.

The rows are compared after the hook and the mapper. So a hook can fill the gaps:

```typescript
const hooks = { beforeInsert: (user: User): User => ({ ...user, city: user.city ?? null }) }
```

A field that the table does not have makes `KnexRepository` fail at the first row. `MikroRepository` ignores a field that the entity does not have, as `insert()` does.

### Missing values and defaults

| In the rows | What is stored |
|---|---|
| No row has the field | the default of the column |
| Every row has `undefined` | the default of the column |
| Some rows have `undefined` | the default in these rows; `BulkLoad` refuses it, see below |
| `null` | `NULL`. For an autoincrement key of a MikroORM entity, the database gives the key |

`BulkLoad` loads a column for all rows or for none. So for a column with a default, it refuses `undefined` in some rows and a value or `null` in others, with the code `ERR_BULK_INSERT_FIELDS`. It also needs a value or `null` in at least one field of the first row. If `null` and `undefined` should both give the default, set [`keepNulls: false`](bulk-insert-strategies.md#options-of-bulkload).

### Types of values

You can give a `Date`, a `Buffer`, a `bigint`, and an object or an array for a JSON column. A `Date` is stored as `insert()` stores it. With MikroORM, an array for an array property, such as `string[]` or an array of an enum, is stored as `insertMany()` stores it. Seven things need care:

- **With MikroORM on PostgreSQL, `bulkInsert()` does not check the items of an enum array.** An item that the enum does not have is stored, without an error. `insertMany()` refuses it, and so does `bulkInsert()` on SQL Server.
- **With `KnexRepository` on SQL Server, give a time as a `Date` and not as text.** `BulkLoad` reads a text without a time zone in the time zone of the process. If that is not UTC, another time is stored, without an error.
- **Give a field one type in all rows.** When a batch on SQL Server has the number `1` and the text `'007'` in one field, the server turns the text into a number and stores `7`.
- **A text for a JSON column must already be JSON.** `bulkInsert()` writes it as it is.
- **With MikroORM on SQL Server, an array property takes only simple values,** such as texts and numbers. SQL Server has no arrays, so the items are stored in one text. An array with an object, a `Date`, a `Buffer` or an array in it is refused with `ERR_BULK_INSERT_FIELDS`. Declare such a property as `json`.
- **With MikroORM on PostgreSQL, a full-text column (`tsvector`) gets other content than with `insertMany()`.** `insertMany()` sends the text through `to_tsvector()`, and `bulkInsert()` does not.
- **An SQL fragment is not a value.** `raw()` of MikroORM always makes the insert fail. `sql` of Kysely and `knex.raw()` do so with `COPY` and `BulkLoad`.

On SQL Server, use `nvarchar` columns for letters outside the collation of the database.

## When an insert fails

### What stays saved

`COPY` and `BulkLoad` save all rows or none. Batches outside a transaction do not: the batches sent before the error stay in the table. Call `bulkInsert()` inside `scope.transaction()` when you use batches and need all rows or none.

One case stays open outside a transaction. If the connection is lost right after the last row was sent, the caller gets an error, but all rows can be saved. So look into the table before you repeat an import after a lost connection.

### Which error the caller gets

| What went wrong | Error |
|---|---|
| The source fails, or the hook or the mapper throws | that error itself |
| The database refuses a row | the error of the driver, so [`isUniqueViolation()`](database-errors.md) works |
| `BulkLoad` cannot take a value | a message that names the column, such as `Column "price": Invalid number.` |
| The rows have different fields, or `bulkInsert()` cannot load a field | `code` is `ERR_BULK_INSERT_FIELDS` |
| The mapper returns nothing for a row | `Row 2 of bulkInsert() is missing: …` |
| The source gives no row for too long | `code` is `ERR_STREAM_IDLE`, or `ETIMEOUT` on SQL Server. See [A source that is slow or stops](#a-source-that-is-slow-or-stops) |
| The transaction is busy with another `bulkInsert()` or an open stream | `code` is `ERR_BULK_INSERT_OPEN` or `ERR_STREAM_OPEN` |

### Which messages can show values

Error messages end up in logs, so it matters which ones can contain data from your rows.

- **PostgreSQL:** the errors of the server can show a value, for example `invalid input syntax for type integer: "abc"`. The `detail` and `where` of the error can show one too.
- **SQL Server, both repositories:** the error for a duplicate key (2601, 2627) shows the key.
- **SQL Server with `MikroRepository`, or in batches:** the server converts the values, and its messages can show them. This holds for 245 (a text that is no number) and 2628 (a text that is too long).
- **SQL Server with `KnexRepository` and `BulkLoad`:** the driver checks the values first. Its message names the column and the reason, and leaves the value out.

The number of a SQL Server error is in `error.number`. With `BulkLoad`, a text that is too long can also be error 4815: always with Knex, and above 4,000 characters with MikroORM. The toolkit then adds the name of the column to the message, and the number is in `error.cause.number`.

### What happens to the source

When `bulkInsert()` fails, it destroys the source. A source that reads from another database then gives its connection back.

- **Join streams with `pipeline()`, not with `.pipe()`.** After `reader.pipe(source)`, only `source` is destroyed. `reader` stays open and keeps its connection.
- **On SQL Server, take rows from `KnexRepository.stream()` or `scope.stream()`, not from `knex(...).stream()`.** When the raw stream is destroyed, Knex gives its connection back while rows still arrive, and the next query can hang.

### What happens to the connection

The next call of the repository works, and you do not have to do anything. Usually the connection stays open and goes back to the pool. SQL Server has three exceptions:

- **`KnexRepository` outside a transaction** closes the connection after a failed `BulkLoad`, and the pool opens another one. Knex logs a warning about it: `Connection Error: closed after a failed bulk insert`.
- **The server does not answer after a failed load.** `bulkInsert()` waits for the server to end the load, because a rollback sent earlier is refused. After 15 seconds, or after the `timeout` of the strategy when that is longer, it closes the connection and rejects.
- **A trigger runs `rollback transaction`** during a load with `fireTriggers: true` inside a transaction. SQL Server then refuses everything on this connection, so the toolkit closes it. The whole transaction is lost, also when the load ran in a nested one. With `throw` in the trigger the connection stays open, but the whole transaction is lost too, also from a nested one.

## Inside a transaction

The load runs on the connection of the transaction. So its rows are committed or rolled back together with everything else:

```typescript
await scope.transaction(async () => {
  await importRepo.insert({ fileName })
  await priceRepo.bulkInsert(Readable.from(prices()))
})
```

**Let an error of `bulkInsert()` leave the callback.** Then the transaction rolls back, and the row in `importRepo` is not saved without its prices. When you catch the error, the result depends on the moment it came:

- **After the first row was ready:** the transaction is [rollback-only](transactions.md#rollback-only). Nothing is committed, and `scope.transaction()` throws a `TransactionRolledBackError`.
- **Before that:** the transaction can still commit, without the rows. This is the case when the source fails before its first row, or the hook or the mapper throws on the first row.

**Await every call before the next one.** A call that is still running when `bulkInsert()` starts holds the connection. The insert then waits for it, or fails with Knex on SQL Server. A call that starts while the insert runs is refused, which the next section explains.

## Read and write at the same time

A transaction has one connection, and it does one thing at a time. While `bulkInsert()` loads rows, the load holds that connection until its last row, so nothing can be read there.

If the source asked the same transaction for something, the insert would wait for a row, and the row would wait for the connection. So the toolkit refuses every other call of the transaction while a `bulkInsert()` runs. Such a call fails at once with the code `ERR_BULK_INSERT_OPEN`: a repository method, a lock, a stream or a nested transaction. This also holds before the first row, and on every database, so that code which works on one also works on the others.

This is the usual way to meet it:

```typescript
// Wrong: the source asks the transaction for each row, while the insert waits for that row
async function* pricesWithCurrency() {
  for await (const line of fileRows) {
    const country = await countryRepo.findById(line.countryId)
    yield { ...line, currency: country?.currency }
  }
}
await scope.transaction(() => priceRepo.bulkInsert(Readable.from(pricesWithCurrency())))
```

The other direction is refused too. While a stream of the transaction is open, `bulkInsert()` fails with `ERR_STREAM_OPEN`, also when it gets that very stream. See [Streams inside a transaction](streams.md#streams-inside-a-transaction).

There are three ways to do it right.

### A small lookup: read it before the insert

```typescript
await scope.transaction(async () => {
  const countries = await countryRepo.findAll()
  const currencies = new Map(countries.map(({ id, currency }) => [id, currency]))

  async function* pricesWithCurrency() {
    for await (const line of fileRows) {
      yield { ...line, currency: currencies.get(line.countryId) ?? null }
    }
  }
  await priceRepo.bulkInsert(Readable.from(pricesWithCurrency()))
})
```

### Many rows: open a stream before the transaction

The stream then reads on a connection of its own, and the transaction writes on another one:

```typescript
import { pipeline, Transform } from 'node:stream'

const rows = await scope.stream(query) // the first connection
try {
  await scope.transaction(async () => { // the second connection
    await importRepo.insert({ fileName })
    const toPrice = new Transform({
      objectMode: true,
      transform: (row, _encoding, done) => done(null, { sku: row.sku, countryId: row.country_id, amount: row.amount }),
    })
    await priceRepo.bulkInsert(pipeline(rows, toPrice, () => undefined))
  })
} finally {
  rows.destroy() // when the transaction fails before the insert, this gives the connection back at once
}
```

- **The stream does not see what the transaction has written,** because it is not committed yet. Stream only rows that the transaction does not change. On SQL Server, the stream can also wait for the locks on changed rows, while the transaction waits for the stream.
- **This takes two connections of the pool.** When none is free, the second call waits until the pool gives up. By default that is 60 seconds with Knex, and 30 seconds with MikroORM on SQL Server. MikroORM on PostgreSQL has no such limit, so there the stream ends the wait with `ERR_STREAM_IDLE`. In each case the transaction saves nothing.
- **Outside a transaction,** `bulkInsert(repository.stream(…))` needs two connections as well.

The toolkit never takes a second connection by itself. A read there would not see the changes of the transaction, and it could wait for a lock that this very transaction holds.

### Everything is in the database already: use one statement

Write `INSERT … SELECT` or `UPDATE … FROM`. The rows then never travel to Node.js.

### What the toolkit cannot refuse

Some sources can still make the insert and the source wait for each other:

- a source that runs a raw query through `scope.getConnection()`
- a transform that was already reading before `bulkInsert()` was called
- a source that belongs to an outer or a nested transaction

These end with the limit in the next section. To avoid them, make the source inside the call of `bulkInsert()`, and let it ask the database for nothing.

If your code catches `ERR_BULK_INSERT_OPEN` and goes on, the transaction can still commit, without the refused call.

## A source that is slow or stops

**The insert fails with `ERR_STREAM_IDLE` when the source gives no row for 5 minutes.** Without a limit, a source that never ends would hold the connection and all locks of the transaction. The wait for the first row counts. Time in which the database is slow does not. Set another limit in milliseconds when the source waits for a slow service:

```typescript
await priceRepo.bulkInsert(Readable.from(prices()), { idleMs: 15 * 60_000 })
```

`idleMs` is a whole number from 1 to 2,147,483,647, so the limit cannot be switched off. `KnexRepository` and `MikroRepository` take this option. The interface `IRepository` does not have it.

**On SQL Server, the driver usually ends the load earlier,** with the code `ETIMEOUT`. Its request timeout counts the whole load after the first row, also the time in which the source rests. The default is 15 seconds with Knex and 60 seconds with MikroORM. For a long load or a slow source, turn it off in the strategy of the repository:

```typescript
import { KnexRepository, MssqlBulkInsertStrategy } from '@cleverjs/toolkit/knex'

const priceRepo = new KnexRepository<PriceRow, Price, 'id'>(scope, mapper, {
  ...config,
  bulkInsertStrategy: new MssqlBulkInsertStrategy({ timeout: 0 }),
})
```

With `MikroRepository`, the strategy is `new MssqlBulkLoadBulkInsertStrategy({ timeout: 0 })` from `@cleverjs/toolkit/mikro`. `idleMs` still ends a source that has stopped. But a load that waits for a lock of another session then has no limit.

**A stream of the toolkit used as the source has a limit of its own,** for the time in which nobody takes a row. When the insert has to wait longer than that, for example for a lock, the stream ends it with `ERR_STREAM_IDLE`. Raise `idleMs` on the stream then.

## What COPY and BulkLoad do not do

The fast ways skip some work that an `INSERT` does. The toolkit does not switch to batches because of a table or a value. Where a fast way does not fit your table, [choose the batches](bulk-insert-strategies.md#choose-the-batches) for its repository.

### BulkLoad on SQL Server

- **It runs no `INSERT` trigger, and checks no foreign key and no `CHECK` constraint.** So it can store a row that `insert()` refuses. SQL Server marks these constraints as not trusted afterwards. To turn them on, set [`bulkOptions`](bulk-insert-strategies.md#options-of-bulkload) in the strategy of the repository: `new MssqlBulkLoadBulkInsertStrategy({ bulkOptions: { checkConstraints: true, fireTriggers: true } })` with MikroORM, `new MssqlBulkInsertStrategy(…)` with Knex.
- **It needs the right `ALTER` on a table with such a trigger or constraint,** because it switches them off. Without the right, SQL Server gives error 5304. With both options on, the right is not needed.
- **It writes past an `INSTEAD OF` trigger of a view,** straight into the table behind the view. `fireTriggers` turns this trigger on too. SQL Server refuses rows with columns of several tables of a view (error 4405).
- **It writes no value into an identity column.** `MikroRepository` refuses a given id with `ERR_BULK_INSERT_FIELDS`. `KnexRepository` leaves values for identity and computed columns out, without an error.
- **Row level security applies to it** as to an `INSERT`.

### COPY on PostgreSQL

- **It ignores a rule of the table** (`CREATE RULE`), without an error. Triggers and constraints work as with `INSERT`.
- **PostgreSQL refuses it for a view** without an `INSTEAD OF INSERT` trigger (error `42809`), **and for a table with row level security** when the policies count for the role (error `0A000`).
- **It stores a given id** in an identity column.
- **The returned number counts the rows that were sent.** A trigger that drops a row does not lower it.

### Changed tables

The first `bulkInsert()` reads the columns of the table from the database, and later calls do not read them again. Restart the service after you change the columns or their defaults. On SQL Server you can set [`cacheSchema: false`](bulk-insert-strategies.md#sql-server-with-knex-mssqlbulkinsertstrategy) instead.

## How many rows one INSERT takes

This section is about batches and `insertMany()`. `COPY` and `BulkLoad` have no such limit.

A database limits the parameters of one statement, and each value of a row is one parameter. The limit is 65,535 on PostgreSQL and MySQL, and about 2,100 on SQL Server. SQL Server also takes at most 1,000 rows in one `INSERT`.

- **The batches stay under the limit by themselves,** also when you set a larger `batchSize`. On SQL Server, one statement gets at most 500 values, for example 100 rows with 5 columns. Larger statements are slower there: with 2,000 values, each row took almost twice as long in a measurement.
- **`insertMany()` stays under the limit too.** It sends at most 1,000 rows in one statement, or the [`batchSize`](repositories.md#insert-many-rows) that you give. When the database takes less, the toolkit sends less. All statements of one call run in one transaction, so a call that you await saves all rows, or none.
- **`MikroRepository.insertMany()` has no limit of values,** because MikroORM writes the values into the text of the statement. The limit of 1,000 rows on SQL Server holds.
- **A long `$in` list is not split.** On SQL Server, a query of `KnexRepository` or `MikroRepository.stream()` fails above about 2,090 values.

### Tables with a trigger on SQL Server

Error 334 means that the table has a trigger, so SQL Server does not return the saved rows from the same statement. The number of rows does not matter.

- **With an `INSERT` trigger,** `insert()` and `insertMany()` fail. For `MikroRepository`, set `hasTriggers: true` on the entity, and they work. With `KnexRepository`, use `bulkInsert()` with batches, or with `fireTriggers: true`.
- **With an `UPDATE` trigger,** `updateOne()` and `updateById()` of `KnexRepository` fail. `update()` works.
