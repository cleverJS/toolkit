# Changelog

This file is for developers who raise the version of `@cleverjs/toolkit` in a service. It says what changes for the service and what to do about it. Refactoring and tests are left out; `git log` has them.

Each version starts with what you must do or check. Read that part also for a minor version: 4.1.0 is one, and it changes behavior that a service can depend on. "Before" always means the previous release.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [4.5.0] - Unreleased

This version makes three failures easier to answer: a row that is not there, a page that cannot exist, and a wait for a lock that takes too long. It also demands `@cleverjs/condition-builder` 3.1.

### Act or check before you upgrade

- **Raise `@cleverjs/condition-builder` to 3.1.0 or later in the same step.** Before, 3.0.0 was enough. Version 3.0.0 brings the driver `mysql2` into services that have no MySQL, and 3.1.0 no longer does. With an older version you get a peer warning, or an error if your package manager is strict. Coming from 3.0.0, look at two things: some error texts of `deserialize()` changed, and the type `AllowedFields` has one more form. See the [changelog](https://github.com/cleverJS/condition-builder/blob/main/CHANGELOG.md) of that package. From 1.x or 2.x, follow [Upgrading to 3.0](https://github.com/cleverJS/condition-builder/blob/main/docs/upgrading-to-3.0.md) first.
- **`new Paginator()` refuses a page that cannot exist.** It throws a `RangeError` with the code `ERR_PAGE_OUT_OF_RANGE` when the page size or the first row of the page is not a whole number up to 2^53 - 1. Before, the result depended on the library:

  | Options | `KnexRepository` | `MikroRepository` |
  |---|---|---|
  | `page: 1e18, perPage: 1000` | gave rows from the second row on, without an error | an error of the database |
  | `perPage: NaN` | read the whole table | an error of the database |
  | `page: NaN` | gave the first page | gave the first page |

  Look for places that pass the numbers of a request to `Paginator` unchecked, and check them first. Otherwise the client still gets a 500. See [Check the numbers of a request first](docs/utilities.md#check-the-numbers-of-a-request-first).

### Added

- **`updateOne()` and `updateById()` give their error a code when the row is not there:** `ERR_UPDATE_NOT_FOUND`. So a service can answer 404 without comparing the message, which has not changed. See [Update one row](docs/repositories.md#update-one-row).
- **`isLockTimeout(error)`** tells that a wait for a lock took too long, so that a service can answer "somebody else is changing this, try again". It also recognizes a named lock that was not granted in time. See [Database errors](docs/database-errors.md).

### Documentation

- **[Limit the wait for a row](docs/transactions.md#limit-the-wait-for-a-row)** is new. `waitMs` of `scope.lock()` limits only the wait for that lock, and a write after it can wait without an end on PostgreSQL. One setting of the connection limits every wait.
- **[Keep unused packages out](docs/installation.md#keep-unused-packages-out)** is new. pnpm installs `knex`, `tedious` and other drivers that your service does not use, because GitHub Packages does not say that they are optional. A few lines in `pnpm-workspace.yaml` stop that.

## [4.4.0] - 2027-01-01

This version accepts only `@cleverjs/condition-builder` 3.x. The code of the toolkit has not changed.

### Act or check before you upgrade

- **Raise `@cleverjs/condition-builder` to 3.0 in the same step, if your service still has 1.x or 2.x.** Before, the toolkit accepted them too. They let a client filter by columns that it should not reach. With an older version you now get a peer warning, or an error if your package manager is strict. A service does not compile against 3.0 without changes: follow [Upgrading to 3.0](https://github.com/cleverJS/condition-builder/blob/main/docs/upgrading-to-3.0.md) of that package. The entry for 4.3.0 names the two things to look for around the repositories.

A service that already has 3.x has nothing to do.

## [4.3.0] - 2026-12-31

This version works with `@cleverjs/condition-builder` 3.0. It also demands versions of MikroORM and `tedious` without known security faults.

### Act or check before you upgrade

- **With MikroORM, raise all `@mikro-orm/*` packages to 7.2.17 or later.** Before, 7.2.13 was enough. The versions in between have known security faults, among them an SQL injection through `populate` and entity filters that are not applied: see the [advisories of MikroORM](https://github.com/mikro-orm/mikro-orm/security/advisories). An older version gives a peer warning, or an error if your package manager is strict.
- **With Knex on SQL Server, raise `tedious` to 20.6.0 or later.** Before, 20.0.0 was enough. The older versions have known security faults: a server that somebody else controls can make the process hang, or get the password although the service asked for encryption. See the [advisories of tedious](https://github.com/tediousjs/tedious/security/advisories). MikroORM 7.2.17 brings 20.6.0 itself, so there only a `factory` of your own for `BulkLoad` needs this step.
  - With `encrypt: true`, the driver no longer connects to a server that refuses encryption. Before, it went on without encryption and gave no warning.
  - Check that your service sets `encrypt: true` at all. Without it neither Knex nor MikroORM encrypts the connection, and a newer `tedious` does not change that. See [Encrypt the connection to SQL Server](docs/installation.md#encrypt-the-connection-to-sql-server).
- **Raise `@cleverjs/condition-builder` to 3.0.** The toolkit still accepts 1.1 or later and 2.x, so you can upgrade the toolkit first. But do not put 3.0 off: the older versions let a client filter by columns that it should not reach. A service does not compile against 3.0 without changes. Follow [Upgrading to 3.0](https://github.com/cleverJS/condition-builder/blob/main/docs/upgrading-to-3.0.md) of that package. In the code around the repositories, look for two things:
  - Each adapter in the registry needs the name of the database: `new KnexConditionAdapter({ dialect: 'postgres' })`. On SQL Server it is `'mssql'`.
  - `null` in a call of the builder throws, as in `ConditionBuilder.create({ deletedAt: null })`. Before, it meant `IS NULL`. Write `create({ deletedAt: { $isnull: true } })` or `.where('deletedAt').isNull()`.

### Changed

- **`@cleverjs/condition-builder` 3.x is accepted.** With it, filters for text work on SQL Server. `$ilike` in a `MikroRepository` was an SQL error there, and is sent as `LIKE` now. A text that goes through `escapeLikeValue()` is also found when it holds a `[`, with both repositories. With 1.x and 2.x nothing changes.

## [4.2.0] - 2026-12-29

This version adds three helpers for imports and exports. There is nothing to do or check before you upgrade.

### Added

- **`readLines(source, { lineBytes, totalBytes })`** in `/streams` gives the lines of a file or a request one by one. It limits the length of a line, the size of the source and the time in which the source gives nothing. See [readLines](docs/utilities.md#readlines).
- **`inBatches(rows, size)`** in `/streams` groups the rows of a stream, so that one query can serve a whole group. See [Read other tables beside a stream](docs/streams.md#read-other-tables-beside-a-stream).
- **`StreamLimit`** in `/streams` limits how many streams and bulk inserts run at a time, so that exports do not take the whole connection pool. It has `open()` for `repository.stream()`, `openAsync()` for `scope.stream()` and `run()` for `bulkInsert()`. See [StreamLimit](docs/utilities.md#streamlimit).

### Fixed

- **A `stream()` without rows that nobody read stayed open for ever.** That happened when the query found nothing, or when the mapper returned nothing for every row. The connection was back in the pool, but the stream never emitted `close`. Now it ends after `idleMs`, by default 5 minutes, without an error. This holds for `repository.stream()` and `scope.stream()`.

## [4.1.0] - 2026-12-28

`bulkInsert()` of `MikroRepository` now uses the bulk load of the database, also inside a transaction. That is several times faster than the batches of 4.0.0. An `insertMany()` that you await saves all rows or none, and with MikroORM on SQL Server it no longer returns ids of other rows. Streams no longer hang when a connection is lost, and `scope.stream()` reads a query of your own row by row. New are also named locks and functions that recognize database errors.

### Act or check before you upgrade

Read "Every service", then only the groups of your library and your database. If you come from 3.x, start with [Upgrading from 3.x to 4.0](docs/upgrading-to-4.0.md).

**Every service**

- **Raise the peer packages.** The toolkit uses internals of these packages, so it now allows only versions close to the tested ones. Another version gives a peer warning, or an error if your package manager is strict.

  | Package | 4.0.0 | 4.1.0 |
  |---|---|---|
  | `knex` | `^3.0.0` | `>=3.3.0 <3.4.0` |
  | `kysely` | `>=0.27.0` | `>=0.29.9 <0.30.0` |
  | `tedious` | `^19.0.0 \|\| ^20.0.0` | `^20.0.0` |

- **Give all rows of one `bulkInsert()` the same fields.** The first row decides, after the hook and the mapper. Another set of fields now fails with the code `ERR_BULK_INSERT_FIELDS`. Before, a field that only a later row had was lost without an error. A field that a later row did not have became `NULL` with Knex on PostgreSQL, and also with a `pool` of your own. Everywhere else it got the default of the column. **To keep the default, give `undefined` and not `null`.** Look for sources that leave a field out when it has no value:

  ```typescript
  Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor' }]) // refused now
  Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor', city: null }]) // Bor gets NULL
  Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor', city: undefined }]) // Bor gets the default of the column
  ```

  On SQL Server, `BulkLoad` refuses the last form when the column has a default. There, give `null` and set `bulkOptions: { keepNulls: false }` in the options of the strategy. Then every `null` of that repository gets the default.
- **A mapper must return something for each row of a `bulkInsert()`.** If it returns `null` or `undefined`, the insert now fails. Before, a later row was left out without an error. If you used this to skip rows, filter them before the insert.
- **Do nothing else in a transaction while one of its streams is open.** Every other call of the toolkit in that transaction is now refused with the code `ERR_STREAM_OPEN`, a nested transaction and `bulkInsert(repository.stream())` included. Before, such calls worked with short results and hung with large ones. Look for repository calls inside a `for await` over a `stream()`. Read the rows into an array first. Look for raw queries through `scope.getConnection()` too: only Knex on SQL Server refuses them, and elsewhere they run between the rows. See [Streams inside a transaction](docs/streams.md#streams-inside-a-transaction).
- **Do nothing else in a transaction while a `bulkInsert()` runs.** Every other call of the toolkit is now refused with the code `ERR_BULK_INSERT_OPEN`, also a second `bulkInsert()` and a call that the source of the rows makes. Look for `Promise.all` with a `bulkInsert()` in it, for sources that look something up for each row, and for a bulk insert strategy of your own that calls a repository. Read what the source needs before the insert. A raw query in the source is not refused. With many rows it waits for the insert, and the insert for it, until `ERR_STREAM_IDLE` after 5 minutes. Before:
  - With MikroORM, such calls worked, because the rows went in batches.
  - With Knex on PostgreSQL, a parallel call worked, and a call of the source waited for ever.
  - With Knex on SQL Server, a call of the source failed, and a parallel call worked only in some cases.
- **A stream fails when nobody takes a row for 5 minutes.** The code is `ERR_STREAM_IDLE`. Before, it could wait for ever and hold a connection. Look for loops that work longer than that on one row. Set another limit with `repository.stream(payload, { idleMs })`.
- **A `bulkInsert()` fails when its source gives no row for 5 minutes,** with the same code. The wait for the first row counts, so `bulkInsert(repository.stream(payload))` with a slow query can fail. Set another limit with `bulkInsert(rows, { idleMs })`.
- **An error in rows that a stopped stream did not read may no longer roll the transaction back.** When the code stops a stream early, for example with `break`, the query now ends at once. Before, the toolkit read all remaining rows and dropped them, and an error in one of them made the transaction rollback-only. Now it counts only if the database has already reported it. A `knex.raw()` stream on SQL Server is still read to its end, and so is a stream on any database other than PostgreSQL and SQL Server.
- **The result of `stream()` is typed `Readable`, no longer `PassThrough`.** Change the type of variables and of methods that override `stream()`.

**PostgreSQL, with MikroORM or Knex**

- **PostgreSQL 17 is the lowest supported version.** Nothing is tested on an older one, and `bulkInsert()` with `COPY` can fail there with a syntax error of the server.
- **A `stream()` outside a transaction now opens one for the time of the read.** Check `idle_in_transaction_session_timeout` on your server. If it is set, the server ends a stream whose reader rests longer than that.

**MikroORM, on every database**

- **A failed `insertMany()` outside a transaction now saves no row.** Before, MikroORM sent 300 rows in one statement, and the statements before the error stayed saved. Check code that goes on from the last saved row. For more than one row, the call now opens a transaction.
- **`insertMany()` returns a key with a custom type as `insert()` does,** as the value that the type makes for your code. Before, it was the value of the database. Look for code that converts this key itself. This also holds for a `bigint` key that the entity declares as a number: before, it was a text.
- **Remove `resultCache.global` from the configuration of MikroORM,** if you have it. `MikroRepository` no longer takes the rows of its own table from that cache, so each call asks the database. Before, `findAll()`, `count()` and the other reads could give an old answer. Related rows that MikroORM loads in a query of their own can still be old. If you need a cache, keep it in the service. [Why](docs/repositories.md#read).
- **An id that you give is no longer dropped.** This is about autoincrement keys in `bulkInsert()`. Before, the toolkit left the id out, and the database chose another one. Now PostgreSQL stores your id, and SQL Server refuses it. Look for rows with an id that you did not mean, such as `id: 0`. With `null` or `undefined` the database still chooses. Only a `BulkLoad` with a `factory` of your own still leaves the id out.
- **`bulkInsert()` stores a `Date` in the time zone of the MikroORM configuration, as `insert()` does.** By default that is UTC. Before, a `timestamp` column without a time zone on PostgreSQL got the time in the zone of the process. Check this if your process does not run in UTC. Rows that are already stored do not change. A `BulkLoad` with a `factory` does not use this time zone; `tedious` converts the `Date`, as before.
- **`bulkInsert()` refuses a key in a relation over several columns,** for example `{ shop: ['eu', 'w7'] }`. The code is `ERR_BULK_INSERT_FIELDS`. Before, the whole key could be stored as one text in the first column, without an error. Give a plain field for each column of the relation instead. When all of them have a value, they are stored, whatever the relation holds. An entity with a plain field for only some of the columns is refused too, also with rows from `stream()`. Before, such rows could be stored right. Add the missing fields, or use `insertMany()`.
- **`bulkInsert()` and `stream()` use the schema that `insert()` uses.** If the entity names none, that is the schema of the `EntityManager` or of the configuration. Before, they used the table that the database found by its bare name, and that could be another one.
- **`getTable()` returns `schema.table` in that case,** and no longer the bare name. Look for subclasses that put it into their own SQL as `"${this.getTable()}"` or use it as the name of a lock.
- **An SQL fragment as a value fails with `COPY` and `BulkLoad`,** for example `` sql`now()` `` of Kysely. Batches still run it. Give a value, or [choose the batches](docs/bulk-insert-strategies.md#choose-the-batches).
- **`stream()` prefers the name of a property.** It now takes property names in `select`, `sort` and `condition`; column names still work. If a name is a property and also the column of another property, it now means the property. Before, a call with a property name that differs from its column failed. Such calls work now, and they return rows without the filters of MikroORM, as every `stream()` of `MikroRepository` does. See the warning in [Stream one table](docs/streams.md#stream-one-table).
- **A bulk insert strategy of your own gets more.** The rows now include the autoincrement key when the rows have it, and the table can carry a schema. If your strategy hands the rows on to one of the toolkit, pass the whole context on with `{ ...context }`. It holds the new `valueAsSent`, which writes dates and JSON correctly.

**MikroORM on PostgreSQL**

- **Install `pg` and `pg-copy-streams`,** because `bulkInsert()` now uses `COPY` by default, also inside a transaction. Before, it inserted in batches of 1,000 rows. 200,000 rows took 0.4 s instead of 1.7 s in our measurement. Without the packages the rows still go in batches, and one warning per process says so.
- **Choose the batches for a view without an `INSTEAD OF` trigger, a table with row level security, or a table with a rule.** PostgreSQL refuses `COPY` for the first two. For a rule (`CREATE RULE`) there is no error: `COPY` ignores it. [Choose the batches](docs/bulk-insert-strategies.md#choose-the-batches) shows how.
- **Outside a transaction, a failed `bulkInsert()` now saves no row.** Before, the batches sent before the error stayed saved. Check code that goes on from the last saved row.
- **Outside a transaction, `bulkInsert()` holds one connection of the pool until its last row.** Before, it gave the connection back between two batches. A source that reads from the same pool now needs a second connection.
- **`resolveMikroBulkInsertStrategy()` returns the `COPY` strategy also without `pgPool`.** Before, it returned the batches.
- **With a `pool` of your own, also read "Knex on PostgreSQL".** The entries on `undefined` and on arrays hold for you too.
- **A pool adapter or a mock that you pass as `pool`** must now also answer `client.query(sql, parameters)` with `{ rows }`. The toolkit reads the columns of the table with it. A `pg.Pool` does this already.

**MikroORM on SQL Server**

- **Check data that was saved with ids from `insertMany()`.** Before, the ids could belong to other rows of the same call, without an error. Children that a service saved with them can stand under the wrong parent. We saw it from about 150 rows in one call, and in some tables from 50, in every kind of table whose id the database makes. Tables whose id the service gives are not affected. [How to look for such rows](docs/repositories.md#flush-and-eminsertmany-of-mikroorm-on-sql-server).
- **Look for `flush()` and `em.insertMany()` with many new rows.** MikroORM itself has this fault, and the toolkit cannot cure it there. The same page says what to do.
- **`insertMany()` now sends `merge into` in place of `insert into`,** when the database makes the id. A database user needs no other right for it. 300 rows take about 50 ms, 15 ms more than before. Four things can be different for you:
  - The ids can rise in another order than the items, when some items lack a field whose column has a default in the database. Those items now go in a statement of their own. Look for lists that you sort by id to get the order of the insert. Give every item the same fields, or sort by a column of your own. SQL Server never promised this order.
  - The rows go one by one when a value is a sub-select, such as `raw('select …')`, when a custom type puts SQL around its value, or when SQL Server refuses a `MERGE` with the value, such as `raw('next value for …')`. 300 rows then take 1 to 2.5 s.
  - An error of a constraint has the same number, but its text names the `MERGE` statement.
  - A duplicate for a unique index with `IGNORE_DUP_KEY` is now an error. Before, SQL Server dropped the row.
- **Raise `@mikro-orm/mssql` to 7.2.13 or later, together with `@mikro-orm/core`.** Versions 7.1.6 to 7.2.3 bring `tedious` 20.0.0, and with it the first `stream()` ends the process. Do not force an older `tedious` with an override.
- **Add one line to the configuration of MikroORM,** so that `bulkInsert()` uses `BulkLoad`, also inside a transaction:

  ```typescript
  import { allowBulkLoad } from '@cleverjs/toolkit/mikro'

  MikroORM.init({
    // ...
    onCreateConnection: allowBulkLoad,
  })
  ```

  Without the line, the rows go in batches as before, and one warning per process says so. In our measurement, 200,000 rows took 1.2 s with the line and about 40 s without it.
- **Know what changes with this line:**
  - `INSERT` triggers do not run, and foreign keys and `CHECK` constraints are not checked. The batches did both. To keep them, configure the repository with `new MssqlBulkLoadBulkInsertStrategy({ bulkOptions: { checkConstraints: true, fireTriggers: true } })`. Without these options, a database user who has no right `ALTER` on such a table gets error 5304.
  - The request timeout, 60 seconds by default, counts the whole load, and no longer one batch. For a longer load, pass `timeout` to the strategy.
  - Outside a transaction, a failed load saves no row, and the load holds one connection until its last row. Both are as described for PostgreSQL above.
  - A number with a fraction for an integer column fails. The batches cut the fraction off.
  - For a column with a default, `undefined` in some rows and a value in others is refused.
- **An array property takes only simple values in `bulkInsert()`.** An array with an object, a `Date`, a `Buffer` or an array in it is refused with the code `ERR_BULK_INSERT_FIELDS`. An item that the enum of the array does not have is refused too, as by `insertMany()`. Before, a `BulkLoad` with a `factory` stored such arrays as JSON text, and `findAll()` gave back broken items. The batches refused every array. For an array with objects, declare the property as `json`.
- **Remove a `factory` that you made only to get `BulkLoad`,** and add the line above. With a `factory`, `BulkLoad` still runs only outside a transaction. The changes under "Knex on SQL Server" that name a `factory` then apply to you.
- **`stream()` is slower:** 200,000 rows took 0.5 s instead of 0.2 s in our measurement. It also no longer shows one moment. When another request changes the column you sort by, a row can be missing or come twice. In return, a lost connection no longer makes it hang or ends the process. For rows that must show one moment, read in a `serializable` transaction.

**Knex, on every database**

- **`insertMany()` sends at most 1,000 rows in one statement.** More rows go in several statements in one transaction. Before, only SQL Server split them. On MySQL the result has one generated id for each statement, so 2,500 rows now give three ids. Give a larger `batchSize` if you need one statement.
- **Look for an `insertMany()` that nobody awaits inside `scope.transaction()`,** when it can have more than 1,000 rows. On PostgreSQL and MySQL it can now be saved in part, and the transaction reports no error. Before, its one statement was still saved as a whole. Await the call.
- **A callback that calls `rollback()` itself now makes `scope.transaction()` reject,** with the error `Transaction rejected with non-error: undefined`. Before, it resolved with `undefined`, as if the transaction had been saved. In both cases nothing is saved. Look for `rollback()` on what `scope.getConnection()` returns. To roll back, throw an error and catch it outside the transaction: see [Rules inside a transaction](docs/transactions.md#rules-inside-a-transaction). `rollback(error)` with an error rejects with that error, as before.

**Knex on PostgreSQL**

The entries on `undefined` and on arrays also hold for MikroORM when you give `COPY` a `pool` of your own.

- **`bulkInsert()` stores a `Date` in the time zone of the process** when the column is a `timestamp` without a time zone. Before, it stored UTC. Check this if your process does not run in UTC, because old and new rows then differ.
- **A field with `undefined` gets the default of its column.** Before, it got `NULL`. Give `null` if you mean `NULL`.
- **An array is stored as a PostgreSQL array,** as `insert()` does it. Before, it was stored as JSON text. For a `json` or `jsonb` column nothing changes. For a `text` column, use `JSON.stringify()` if you want the JSON.

**Knex on SQL Server**

The first four entries also hold for MikroORM when you give `BulkLoad` a `factory` of your own.

- **`bulkInsert()` stores `null` as `NULL`.** Before, the column got its default. So `null` for a `NOT NULL` column with a default now fails. Give `undefined` in every row to get the default, or bring the old behavior back with `bulkOptions: { keepNulls: false }` in the options of the strategy.
- **For a column with a default, `undefined` in some rows and a value in others is refused,** with the code `ERR_BULK_INSERT_FIELDS`. Before, these rows got the default.
- **A schema `inspector` of your own should say `hasDefault` for each column.** A column without it is treated as one that has a default, so the entry above applies to it.
- **A text that is too long gives an error that names the column.** Code that looks for the number 4815 finds it on the `cause` now, and no longer on the error itself.
- **Await every call inside a transaction.** An `updateOne()` or `updateById()` that is not awaited, and still has to send its second statement when the callback returns, now rolls the transaction back. Before, the transaction could commit without the update. When the callback throws, calls that still run or wait are now stopped, and their promises reject. If nobody handles such a rejection, Node.js ends the process by default.
- **A slow reader of a `stream()` can make writers wait.** Before, Knex collected the rows in memory while the reader rested. Now the query rests too, and SQL Server keeps some rows locked, unless the database setting READ_COMMITTED_SNAPSHOT is ON. Turn it on, or choose a shorter `idleMs`.

**Unit tests with mocks**

- **A mocked `EntityManager`** also needs `getDriver().getSchemaName()` and `getPlatform().getDefaultSchemaName()` for `bulkInsert()` and `stream()` of `MikroRepository`. `stream()` also calls `compile()` on the Kysely query. `insertMany()` needs `getPlatform().usesOutputStatement()`, and `transactional()` for more than one row.
- **A mocked Knex transaction** also needs `isCompleted()`. `KnexConnectionScope` asks it before each repository call inside a transaction.

### Added

- **The option `batchSize` for `insertMany()`** of both repositories, with the type `IInsertManyOptions`. It is the largest number of rows in one `INSERT`, 1,000 by default. The toolkit lowers it to what the database takes. See [Insert many rows](docs/repositories.md#insert-many-rows).
- **`scope.lock(name, { waitMs })`** takes a named lock until the transaction ends, on PostgreSQL and SQL Server. It protects code that reads, decides and then writes. With it come the interface `ITransactionLock` and the error `LockNotGrantedError`. See [Named locks](docs/named-locks.md).
- **`scope.stream(query, { idleMs })`** gives the rows of a Kysely or Knex query one by one, on PostgreSQL and SQL Server. One query needs no transaction. See [Streams](docs/streams.md).
- **`isUniqueViolation()`, `isForeignKeyViolation()` and `isDeadlock()`** recognize an error of PostgreSQL or SQL Server, also inside a `TransactionRolledBackError`. See [Database errors](docs/database-errors.md).
- **`allowBulkLoad`** in `/mikro` lets `BulkLoad` run on the connections of MikroORM, see above.
- **`COPY` and `BulkLoad` inside a transaction of MikroORM.** `pool` and `factory` are now optional in the options of the two strategies. `PostgresCopyBulkInsertStrategy` ignores `fallbackInTransaction` now, because it no longer needs another way there.
- **The entry point `/streams`** with `writeRow()` and `peekAndReplayStream()`. `writeRow()` writes one row and waits while the consumer is slow. It rejects when the stream is closed, where a wait for `drain` never ends. See [Utilities](docs/utilities.md).
- **The option `idleMs`** for `stream()` and `bulkInsert()` of both repositories, with the type `IRowStreamOptions`. `IRepository` has it only for `stream()`.
- **`bulkInsert()` takes any `Readable`,** for example `Readable.from(rows)`. Before, its type asked for a `PassThrough`, so you can remove such casts.

### Changed

- **`stream()` on PostgreSQL is three to four times faster.** `KnexRepository.stream()` no longer needs the package `pg-query-stream` there. Keep the package if you call `.stream()` of Knex yourself.
- **The hook `beforeInsert` and the mapper see the first row of a `bulkInsert()` once.** Before, they got it twice.
- **Batches on SQL Server hold at most 500 values,** for example 100 rows with 5 columns. Before, a batch had 1,000 rows, whatever the number of columns.

### Fixed

Transactions:

- **Knex on SQL Server: a call of a transaction could run outside it.** That happened with parallel calls, with a call during a stream, and after a lost connection. Its row stayed after a rollback. Now all calls of a transaction run on its own connection, one after another, also raw queries through `scope.getConnection()`.
- **Knex on SQL Server: a rollback during a running call left the transaction open.** The connection went back to the pool, and later writes on it reported success but were never committed.
- **Knex on SQL Server: the `isolationLevel` of a transaction stayed on its connection.** Later queries outside a transaction ran with it on that connection, until another transaction changed it. After `serializable`, a slow stream there could make writers wait. Now the connection goes back to the pool with its own level.
- **Knex: `scope.transaction()` reported success when its callback rejected without a value,** for example through a plain `reject()`, although everything was rolled back. On SQL Server, `null` and an empty text did the same. Now it rejects, also in a nested transaction. When there is no value to pass on, the error is `Transaction rejected with non-error: undefined`.
- **Knex on SQL Server: `scope.transaction()` could report success although its rows were never committed.** That happened when other code had given the connection back with a transaction still open, for example a plain `knex.transaction()` with parallel calls of which one failed. Now a transaction does not begin on such a connection, and the pool replaces it. Single calls outside a transaction can still lose their rows in this way. See [Connections with an open transaction in the pool](docs/transactions.md#connections-with-an-open-transaction-in-the-pool).
- **Knex on SQL Server: a trigger that rolled the transaction back during a `BulkLoad` broke the connection.** Every later call on it failed with error 3971. This needs `fireTriggers: true` and a transaction. Now the toolkit closes the connection.
- **PostgreSQL: a `bulkInsert()` that was not awaited could keep its rows** although the transaction rolled back.
- **MikroORM: a transaction kept in memory everything that its repository calls had read,** until it ended: about 80 MB after 20,000 reads. Now only the results that your code still holds stay in memory.

Values that `bulkInsert()` stored wrong. The first three hold for `KnexRepository`, and for `MikroRepository` with a `pool` or `factory` of your own. **Rows that are already stored stay wrong until you load them again.**

- **PostgreSQL: a `Buffer` was stored as JSON text** in a `bytea` column.
- **SQL Server: a time was rounded to the full second** in a `datetime2`, `datetimeoffset` or `time` column. A time after 23:59:59.5 made the load fail.
- **SQL Server: a value was lost with `BulkLoad`** when the names of two columns differ only in upper and lower case.
- **MikroORM on SQL Server: a time in a `datetime2` column was up to 2 ms off** in batches.
- **MikroORM on PostgreSQL: an empty array for a JSON column was stored as `{}`** in batches, and any other array was refused.
- **MikroORM: a column that a plain field and a relation share was stored as `NULL`,** when the relation was declared after the field and had no value. `bulkInsert()` reported success. This concerns relations over several columns, and fields with `persist: false` beside a relation. Now the value of the plain field is stored.
- **MikroORM on SQL Server: an array for a property such as `string[]` was stored as JSON text** by a `BulkLoad` with a `factory`, and `findAll()` gave back broken items. The batches refused it. Now it is stored as `insertMany()` stores it.
- **MikroORM on SQL Server: `true` and `false` in a JSON column were stored as `1` and `0`.**
- **MikroORM: the options `trim`, `lowercase` and `uppercase` of a text property had no effect in `bulkInsert()`.** The text was stored as it was given.

Bulk inserts and large inserts:

- **MikroORM on SQL Server: `insertMany()` could return the ids of other rows,** without an error. Now each id belongs to its item. See [ADR 0007](docs/adr/0007-row-numbers-for-insert-many-on-sql-server.md).
- **MikroORM: `insertMany()` left a part of the rows saved** when it failed outside a transaction. Now it saves all rows or none.
- **MikroORM on SQL Server: `insertMany()` returned a key that is a text as an object of MikroORM** (`UnicodeString`), also inside a composite key. Now it is a text. 4.0.0 had this fault already.
- **Knex on PostgreSQL and MySQL: `insertMany()` failed with more than 65,535 values.** Now it sends several statements.
- **SQL Server refused batches and `KnexRepository.insertMany()` with more than about 2,100 values,** for example 700 rows with 3 columns. The batches are now smaller, and `insertMany()` sends several statements in one transaction.
- **Knex on SQL Server: `bulkInsert()` failed for every table with a column of a type such as `xml` or `geography`,** also when the rows did not have it. Now it fails only when the rows do. An `inspector` that you wrote only to leave out such a column is no longer needed.
- **Knex on SQL Server: `bulkInsert()` failed for a table name with a hyphen or a space, or a reserved word,** unless you wrote the brackets yourself. Such names still work. Both faults also concerned MikroORM with a `factory`.
- **Knex on SQL Server: after a failed `BulkLoad` outside a transaction, the next query could hang.** The pool now replaces the connection. Knex logs one warning for it: `Connection Error: closed after a failed bulk insert`.
- **Knex on SQL Server: when the source, the hook or the mapper failed during a `BulkLoad`,** the transaction stayed open with its locks. Now it is rolled back.
- **SQL Server: a value that `BulkLoad` refuses** gives an error with the column and the reason. Before, the error could be a bare `AbortError`.
- **MikroORM: `bulkInsert()` failed for every entity with a one-to-many or many-to-many collection,** when the mapper created the entity object. Now an empty collection is left out. One with items still makes the insert fail, because `bulkInsert()` fills only one table.
- **A failed `bulkInsert()` now closes the stream that you passed.** Before, a stream that read from another database could keep its connection.
- **MikroORM with a `factory`:** an unusable connection is now given back to `release()`, and an error of `release()` no longer hides the result of the load.
- **A long `bulkInsert()` no longer blocks the process** when all rows are in memory already.

Streams and the rest:

- **MikroORM: three settings could spoil `updateOne()` and `updateById()`,** because both read the row before they write it. With `disableIdentityMap: true` they returned the changed object and saved nothing. With `resultCache.global` they could leave out a value that the cache still had. With `replicas`, outside a transaction, they read from a replica that can be behind, and failed with `Entity to update not found` or left out a value. Now they read the row from the primary database, without the cache, and save the change.
- **A `stream()` could hang when the connection to the database was lost.** Now it ends with an error.
- **Knex on SQL Server: after a `stream()` that was stopped early, the next query could hang.** A slow reader also made Knex collect the rows in memory.
- **`MikroRepository.stream()` failed with a paginator on SQL Server,** and with a `TypeError` for an entity that has a one-to-many relation. Both work now. The rows come without the filters of MikroORM, also without those that are on by default. See the warning in [Stream one table](docs/streams.md#stream-one-table).
- **`MikroRepository.stream()` with a `Date` in the `condition` could give other rows than `findAll()`.** On SQL Server, a comparison with a `datetime2` column was up to 2 ms off. On PostgreSQL, one with a `timestamp` column without a time zone was off by the time zone of the process. Now both methods find the same rows.
- **`MikroRepository.stream()` left a plain field without a value when a relation shares its column.** The value came only under the name of the relation, or the other way round. Now both names have it.
- **`MikroRepository.stream()` gave a column under a wrong name when an embeddable in a JSON column has a part of the same name.** For example, `street` came as `previous~street`. Now it has its own name.
- **Named imports from an ES module failed when the service started,** for example `import { Paginator } from '@cleverjs/toolkit'`.
- **Knex on MySQL logged a warning at each write** of `KnexRepository`.

## [4.0.0] - 2026-12-25

### Act or check before you upgrade

[Upgrading from 3.x to 4.0](docs/upgrading-to-4.0.md) lists what to look for in a service, and has an ESLint rule that finds the common cases.

- **A repository error that you catch inside `scope.transaction()` no longer lets the transaction commit.** This holds for MikroORM and Knex. The transaction rolls back, and `scope.transaction()` throws `TransactionRolledBackError`. Before, SQL Server could commit the other writes, and PostgreSQL could report success although nothing was saved. Let the error leave the callback, or put the step in a nested transaction.
- **Each call of a `MikroRepository` works in its own `EntityManager`.** Before, all calls of a request shared one. So a repository write no longer saves a change that you made through the `EntityManager` or to a related entity, and two reads return two objects for the same related row. Save such changes through a repository, and compare primary keys.
- **Raise all `@mikro-orm/*` packages to 7.2.13 or later.** Before, 7.0.0 was enough. The driver package matters most, because it brings the Kysely version with the fixes.
- **Unit tests that mock the `EntityManager`** need `fork()`, `getTransactionContext()`, and `getUnitOfWork(false).getIdentityMap()` on the fork.

### Added

- `TransactionRolledBackError`, with the first database error of the transaction as its `cause`.

### Changed

- A stream that the code stops early inside a transaction is read to its end before the next call and the commit. An error in the remaining rows makes the transaction rollback-only. Before, nobody saw such an error. Version 4.1.0 changes this again.

### Fixed

- **MikroORM: a write that had failed could be sent again** by the next write of the same request.
- **MikroORM: `bulkInsert()` with `COPY` or `BulkLoad` wrote its rows outside a transaction** that was opened with `orm.em.transactional()` or `em.begin()`, so they stayed after a rollback.
- **`stream()` and `bulkInsert()` could hang** when the consumer stopped reading.

## Older versions

For versions before 4.0.0, see the [git tags](https://github.com/cleverJS/toolkit/tags) and `git log`.

[Unreleased]: https://github.com/cleverJS/toolkit/compare/4.5.0...HEAD
[4.5.0]: https://github.com/cleverJS/toolkit/compare/4.4.0...4.5.0
[4.4.0]: https://github.com/cleverJS/toolkit/compare/4.3.0...4.4.0
[4.3.0]: https://github.com/cleverJS/toolkit/compare/4.2.0...4.3.0
[4.2.0]: https://github.com/cleverJS/toolkit/compare/4.1.0...4.2.0
[4.1.0]: https://github.com/cleverJS/toolkit/compare/4.0.0...4.1.0
[4.0.0]: https://github.com/cleverJS/toolkit/compare/3.1.1...4.0.0
