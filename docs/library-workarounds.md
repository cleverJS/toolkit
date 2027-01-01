# Library workarounds

Some code of the toolkit is there only because a library, a driver or the database does something wrong or unexpected. This page lists these places, and also the faults that the toolkit does not cure. Read it for one of two reasons:

- **You see something odd in a service,** such as a slow insert, a `merge` in the log or a connection that was closed. The table says whether the toolkit does it on purpose.
- **You raise the version of a library in the toolkit.** The entries say what can then be taken out. Start with [the steps](#when-you-raise-the-version-of-a-library).

A design choice of the toolkit is not listed here. Those are in the [decision records](adr/README.md).

- [All entries](#all-entries)
- [Knex](#knex), [Kysely](#kysely), [MikroORM](#mikroorm), [tedious](#tedious), [pg](#pg), [GitHub Packages](#github-packages)
- [Faults that the allowed versions keep out](#faults-that-the-allowed-versions-keep-out)
- [Add an entry](#add-an-entry)
- [When you raise the version of a library](#when-you-raise-the-version-of-a-library)

## All entries

"Not cured" means that the service must do something itself. The state of the issues is from 2026-12-27.

In the entries, a path such as `scope/KnexConnectionScope.ts` starts in `src/infrastructure/`. The specs are in `tests/infrastructure/` of the repository and are not part of the package.

| Package | Fault | What a service notices | Issue |
|---|---|---|---|
| Knex | [One waiting list for all SQL Server connections](#one-waiting-list-for-all-sql-server-connections) | parallel calls of a transaction run one by one | [6589](https://github.com/knex/knex/issues/6589), open |
| Knex | [A connection goes back with an open transaction](#a-connection-goes-back-with-an-open-transaction) | closed connections, a `Connection Error` warning | no issue; fix [6588](https://github.com/knex/knex/pull/6588), open |
| Knex | [The isolation level stays on the connection](#the-isolation-level-stays-on-the-connection) | one more statement after such a transaction | not reported yet |
| Knex | [A transaction resolves although it rolled back](#a-transaction-resolves-although-it-rolled-back) | an error where Knex alone gives none | [6065](https://github.com/knex/knex/issues/6065), open |
| Knex | [The error of the rollback hides the first error](#the-error-of-the-rollback-hides-the-first-error) | the first error on SQL Server. On PostgreSQL **not cured** | not reported yet |
| Knex | [A stream on SQL Server neither rests nor stops](#a-stream-on-sql-server-neither-rests-nor-stops) | `set xact_abort off` before a query | [1836](https://github.com/knex/knex/issues/1836), open, for the memory |
| Knex | [A failed stream gives its connection back twice](#a-failed-stream-gives-its-connection-back-twice) | nothing | [6288](https://github.com/knex/knex/issues/6288), open |
| Knex | [Knex sends a `Date` as `datetime`](#knex-sends-a-date-as-datetime) | times up to 2 ms off. **Not cured** | not reported yet |
| Kysely | [The connection cannot be reached](#the-connection-cannot-be-reached) | one line of configuration on SQL Server | not reported yet |
| Kysely | [A stream on SQL Server hangs when the connection is lost](#a-stream-on-sql-server-hangs-when-the-connection-is-lost) | slower streams, `sp_cursorfetch` | not reported yet |
| Kysely | [Kysely sends a `Date` as `datetime`](#kysely-sends-a-date-as-datetime) | dates sent as text. Partly **not cured** | not reported yet |
| Kysely | [`null` has the type of a text](#null-has-the-type-of-a-text) | the word `null` in the batches | not reported yet |
| Kysely | [Several errors arrive as an array](#several-errors-arrive-as-an-array) | nothing | not reported yet |
| Kysely | [A transaction that SQL Server has ended looks open](#a-transaction-that-sql-server-has-ended-looks-open) | a query for `@@trancount`. Partly **not cured** | [2208](https://github.com/kysely-org/kysely/issues/2208), open |
| MikroORM | [A batch insert mixes up the ids](#a-batch-insert-mixes-up-the-ids) | `merge` in the log, slower `insertMany()`. `flush()` **not cured** | not reported yet |
| MikroORM | [A failed batch insert keeps a part of the rows](#a-failed-batch-insert-keeps-a-part-of-the-rows) | `begin` and `commit` around `insertMany()` | not reported yet |
| MikroORM | [A backslash before a line break is lost](#a-backslash-before-a-line-break-is-lost) | changed texts on SQL Server. **Not cured** | not reported yet |
| MikroORM | [A subscriber that throws breaks the transaction](#a-subscriber-that-throws-breaks-the-transaction) | connections that never come back. **Not cured** | not reported yet |
| MikroORM | [A failed write is sent again](#a-failed-write-is-sent-again) | two reads give two objects for one related row | not reported yet |
| tedious | [A trigger that rolls back spoils the connection](#a-trigger-that-rolls-back-spoils-the-connection) | a closed connection after a failed load | not reported yet |
| tedious | [A `BulkLoad` rounds times to the full second](#a-bulkload-rounds-times-to-the-full-second) | nothing | not reported yet |
| tedious | [The request timeout counts the whole load](#the-request-timeout-counts-the-whole-load) | `ETIMEOUT` in a long load. **Not cured** | not reported yet |
| tedious | [A refused value hides behind another error](#a-refused-value-hides-behind-another-error) | an error that names the column | fixed in 20.3.10 for the column |
| pg | [A cursor waits for ever when the connection is lost](#a-cursor-waits-for-ever-when-the-connection-is-lost) | sessions `idle in transaction` during a stream | [2468](https://github.com/brianc/node-postgres/issues/2468), open |
| GitHub Packages | [Optional packages look required](#optional-packages-look-required) | drivers that nobody uses in `node_modules`. **Not cured** | [51104](https://github.com/orgs/community/discussions/51104), open |

## Knex

All entries were seen in Knex 3.3.0, the newest release on 2026-12-27.

### One waiting list for all SQL Server connections

A SQL Server connection runs one request at a time, so a second one has to wait. Knex keeps the waiting requests of all connections in one list, and any connection that becomes free takes the newest one. So a call of a transaction can run on another connection. Its row then stays after a rollback.

- **Issue:** [6589](https://github.com/knex/knex/issues/6589), open. Two fixes are proposed and not merged: [6587](https://github.com/knex/knex/pull/6587) and [6554](https://github.com/knex/knex/pull/6554).
- **The toolkit** sends the calls of `scope.transaction()` through a queue of its own, on the connection of the transaction: `scope/MssqlTransactionCalls.ts`.
- **For a service:** parallel calls in a transaction run one after another, so `Promise.all` saves no time. A call that comes too late fails with a text that ends in `so this call was not sent`.
- **Not covered:** `knex.transaction()` called directly. Use `scope.transaction()`.
- **Most of it can go** when a release of Knex has a list for each connection and also the fix of the next entry. The refusals stay: a call after the end of the transaction, after a lost connection, or beside an open stream. The specs `KnexConnectionScope.*.sqlserver.spec.ts` show what still needs the class. If Knex removes the methods that the class replaces, `scope.transaction()` fails with an error that says so.
- **More:** [ADR 0005](adr/0005-own-request-queue-for-knex-on-sql-server.md)

### A connection goes back with an open transaction

On SQL Server, Knex refuses to roll back while a request still runs. It gives the connection back to the pool all the same, with the transaction open. The next user of the connection writes into that old transaction. Its calls report success, and the rows are gone when the connection closes. The pool also gives out a connection that is still busy after a failed `BulkLoad`, and the next query can hang.

- **Issue:** none of its own. The pull request [6588](https://github.com/knex/knex/pull/6588) is open. With it, Knex closes such a connection. [6554](https://github.com/knex/knex/pull/6554) lets the rollback wait for the request.
- **The toolkit** does three things:
  - `scope.transaction()` stops a running request before it rolls back: `scope/MssqlTransactionCalls.ts`.
  - An outermost `scope.transaction()`, the streams and `BulkLoad` do not use a connection on which other code has left a transaction open. They mark it, so that the pool replaces it: `scope/takeConnection.ts`.
  - After a failed `BulkLoad` outside a transaction, the connection is closed: `bulk-insert/knex/MssqlBulkInsertStrategy.ts`.
- **For a service:** the pool opens a new connection, and Knex logs a warning. It is `Connection Error: closed after a failed bulk insert` or `Connection Error: given back to the pool with an open transaction`.
- **Not covered:** a single call of `KnexRepository` outside a transaction, and queries that the service sends through Knex itself. They can still lose a row. So await the calls of a plain `knex.transaction()` one after another, or use `scope.transaction()`.
- **It can go** when a release of Knex has the fix, except the refusals of the entry above. The specs are `KnexConnectionScope.unfinished-calls.sqlserver.spec.ts`, `KnexConnectionScope.left-open.sqlserver.spec.ts` and `MssqlBulkInsertStrategy.failed-load.spec.ts`. Some of their tests expect a new connection or a refusal, so they may have to change.
- **More:** [Connections with an open transaction in the pool](transactions.md#connections-with-an-open-transaction-in-the-pool), [ADR 0005](adr/0005-own-request-queue-for-knex-on-sql-server.md)

### The isolation level stays on the connection

After a transaction with an `isolationLevel` on SQL Server, the pooled connection keeps that level. Later queries on it then run with `serializable`, for example, and make writers wait. On PostgreSQL the level ends with the transaction.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit** sets the level of the connection back before the pool gets it: `scope/KnexConnectionScope.ts`.
- **For a service:** one more statement, `set transaction isolation level …`, and only after a transaction that was given a level. When it fails, the pool replaces the connection.
- **Not covered:** `knex.transaction()` called directly with an `isolationLevel`.
- **It can go** when Knex sets the level back itself. `KnexConnectionScope.isolation-level.spec.ts` must then pass without `#restoreLevel()`.

### A transaction resolves although it rolled back

When the callback of `knex.transaction()` rejects without a value, for example through a plain `reject()`, Knex rolls back and the promise resolves. The caller believes that everything is saved. On SQL Server, `null` and an empty text do the same.

- **Issue:** [6065](https://github.com/knex/knex/issues/6065), open. It is confirmed there for `undefined`.
- **The toolkit** opens each transaction with `doNotRejectOnRollback: false`: `scope/KnexConnectionScope.ts`.
- **For a service:** `scope.transaction()` rejects with `Transaction rejected with non-error: undefined`. It also does so when the callback calls `rollback()` of Knex itself.
- **Not covered:** `knex.transaction()` called directly.
- **It stays** also after the issue is closed, unless `rollback()` without a value rejects too. The tests for a rejecting callback are in `KnexConnectionScope.rollback-only.spec.ts`. No test covers `rollback()` without a value.
- **More:** the introduction of [Transactions](transactions.md)

### The error of the rollback hides the first error

When the rollback itself fails, for example after a lost connection, Knex rejects with the error of the rollback. The error that the callback threw is then hidden. On SQL Server, Knex keeps it in the field `originalError`. On PostgreSQL it is lost.

- **Issue:** not reported yet. A search on 2026-12-28 found none.
- **The toolkit** gives the caller the first error on SQL Server: `#errorBeforeRollback()` in `scope/KnexConnectionScope.ts`.
- **For a service:** the caller gets the error of the callback, and not the one of the rollback.
- **Not covered:** Knex on PostgreSQL. After a lost connection, the caller gets the error of the connection.
- **It can go** when Knex rejects with the error of the callback. The test in `KnexConnectionScope.isolation-level.spec.ts` in which the connection is lost must then pass without the function.
- **More:** the introduction of [Transactions](transactions.md)

### A stream on SQL Server neither rests nor stops

A Knex stream on SQL Server does not wait for a slow reader, so the rows pile up in memory: 47 MB for 200,000 short rows. When the reader stops early, Knex does not cancel the query. It gives the connection back while rows still arrive, and the next query can hang.

- **Issue:** for the memory, [3544](https://github.com/knex/knex/issues/3544) describes this fault. It was closed as a duplicate of [1836](https://github.com/knex/knex/issues/1836), which is open. The early stop is not reported yet.
- **The toolkit** reads with a reader of its own, which pauses, resumes and cancels the request: `stream/knexRows.ts`.
- **For a service:** in a transaction, the text of a streamed select begins with `set xact_abort off;`. Without it, a cancelled query would end the whole transaction when `XACT_ABORT` is on. While the reader rests, SQL Server keeps some rows locked, unless `READ_COMMITTED_SNAPSHOT` is on.
- **Not covered:** `knex(...).stream()`. Use `repository.stream()` or `scope.stream()`.
- **It stays, probably,** also after a fix in Knex. The part that serves both libraries, with the idle limit, is `stream/RowStream.ts`.
- **More:** [ADR 0003](adr/0003-streams-read-with-our-own-reader.md), [ADR 0004](adr/0004-early-stop-ends-the-query.md)

### A failed stream gives its connection back twice

When a Knex stream fails, Knex releases its connection two times. By the second time, the pool may have given it to somebody else. Two streams then share one connection, although the pool has room for more. This is taken from the issue and from the code of Knex 3.3.0. It was not run for the toolkit.

- **Issue:** [6288](https://github.com/knex/knex/issues/6288), open. The fix [6515](https://github.com/knex/knex/pull/6515) is open too.
- **The toolkit** takes and releases the connection of a stream itself, once: `stream/knexRows.ts`.
- **For a service:** nothing changes.
- **Not covered:** `knex(...).stream()`, and `repository.stream()` on a database other than PostgreSQL and SQL Server. Both use the stream of Knex.
- **It can go** only together with the reader, see the entry above.

### Knex sends a `Date` as `datetime`

On SQL Server, Knex gives a `Date` the old type `datetime`, which has steps of 1/300 second. A column with finer steps then gets another time: `22:30:31.123` was stored as `22:30:31.1233333` in a `time` column. A condition with a `Date` is rounded in the same way.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit does not cure this.** It holds for all methods of `KnexRepository` that send a `Date`, and for its batches. Only `BulkLoad` stores the exact time.
- **In the service:** a condition with a `Date` can miss a row whose time was stored exactly, for example by `BulkLoad`. So allow for 2 ms around the limits of a range, and do not search for one exact time. Knex also has the option `options.mapBinding` in the connection settings, which chooses the type of a value. It was not tried with the toolkit.
- **To check after an update:** `_typeForBinding()` in `knex/lib/dialects/mssql/index.js`.

## Kysely

All entries were seen in Kysely 0.29.10, the newest stable release on 2026-12-27. MikroORM sends its queries through Kysely, so they concern `MikroRepository` and `MikroConnectionScope`.

### The connection cannot be reached

Kysely keeps the connection of the driver in a private field. This is no fault, but `COPY` and `BulkLoad` need the connection, and a running request can be paused only through it.

- **Issue:** not reported yet.
- **The toolkit** takes three detours:
  - **`BulkLoad`:** `allowBulkLoad` wraps the method `execSql()` of each new connection. `bulkInsert()` sends a harmless query with a mark, and the wrapped method runs the load before it sends that query: `bulk-insert/mikro/allowBulkLoad.ts`.
  - **`COPY`:** Kysely gets the `COPY` stream in place of the text of a query, and hands it to `pg` as it is: `bulk-insert/mikro/PostgresCopyBulkInsertStrategy.ts`.
  - **Streams on SQL Server:** a cursor of the server, see the next entry.
- **For a service:** MikroORM on SQL Server needs the line `onCreateConnection: allowBulkLoad`. Without it the rows go in batches, with one warning. 200,000 rows then took about 40 s instead of 1.2 s. A trace of the server shows `select 1 as bulk_load where 1 = 0` for each load.
- **It can go** when Kysely gives access to its connection. `kysely-bulk-load.contract.spec.ts` and `kysely-copy.contract.spec.ts` fail when a new Kysely or `tedious` breaks a detour.
- **More:** [ADR 0006](adr/0006-bulk-insert-writes-ready-rows.md), [Fast bulk inserts](installation.md#fast-bulk-inserts)

### A stream on SQL Server hangs when the connection is lost

When the connection is lost while the reader is slow, a Kysely stream on SQL Server hangs, or the process ends.

- **Issue:** not reported yet. The issues found by a search on 2026-12-27 describe other faults.
- **The toolkit** reads through a cursor of the server, a few rows at a time: `stream/cursorRows.ts` and `stream/kyselyRows.ts`.
- **For a service:** the read ends with an error and does not hang. The price is speed: a stream takes about twice as long, and about six times with a network delay of 1 ms each way. It can show changes that were made after it began. A trace shows `sp_cursoropen` and `sp_cursorfetch`.
- **Not covered:** `.stream()` of a Kysely query. Use `scope.stream()`. The cursor also refuses some queries, see [Limits of the query](streams.md#limits-of-the-query).
- **It stays, probably,** also after a fix in Kysely, for the same reason as the reader for Knex. `scope-stream.lost-session.spec.ts` tests it.
- **More:** [ADR 0003](adr/0003-streams-read-with-our-own-reader.md)

### Kysely sends a `Date` as `datetime`

As in Knex, a `Date` gets the type `datetime` on SQL Server, with steps of 1/300 second. A value for a `datetime2` column can then be up to 2 ms off. As a condition, it can find other rows than `findAll()`, because MikroORM sends the time as a text with all milliseconds.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit** sends the text that MikroORM would write. It does so in `bulkInsert()` and in the condition of `MikroRepository.stream()`: `dateAsText()` in `bulk-insert/mikro/valueAsSentBy.ts`.
- **For a service:** a trace shows a text where a date is expected, on both databases.
- **Not covered:** `scope.stream()` and other queries of your own through `getKysely()`. Give the time as a text there, see [Stream a query of your own](streams.md#stream-a-query-of-your-own).
- **It stays** also after a fix in Kysely, because the text also has the time zone of the MikroORM configuration. This matters on PostgreSQL too. A fix in Kysely helps only the queries of your own. **The type `datetime2` alone would be no cure:** since SQL Server 2016, a `datetime` column often does not equal a `datetime2` value with the same milliseconds. The specs are `stored-values.sqlserver.spec.ts` and `MikroRepository.stream-by-time.spec.ts`.

### `null` has the type of a text

On SQL Server, Kysely sends `null` as an `nvarchar` value. SQL Server can refuse that for a column of another type, such as `varbinary`.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit** writes the word `null` into the statement of a batch: `bulk-insert/mikro/KyselyChunkedBulkInsertStrategy.ts`. It does this on every database.
- **For a service:** two batches with `null` in different places have different texts.
- **It can go** when `stored-values.sqlserver.spec.ts` passes without `NULL_OF_ANY_TYPE`.

### Several errors arrive as an array

When SQL Server reports several errors for one statement, Kysely rejects with a plain array, and not with an `Error`. An `instanceof` check then fails.

- **Issue:** not reported yet.
- **The toolkit** takes the first error of the array when a stream opens, and for the `cause` of a `TransactionRolledBackError`: `stream/kyselyRows.ts`, `scope/TransactionLevel.ts`. `isUniqueViolation()` and its siblings look at every error of an array.
- **Not covered:** a query of your own through `getKysely()`. Use the functions of [Database errors](database-errors.md) there.
- **It can go** when Kysely rejects with one error. Keep the check in `database-errors.ts` as long as an older Kysely is allowed.

### A transaction that SQL Server has ended looks open

After a deadlock or a conversion error, SQL Server ends the whole transaction. Kysely does not notice it and sends the next statement. That one runs outside any transaction, and it is saved at once.

- **Issue:** [2208](https://github.com/kysely-org/kysely/issues/2208), open. MikroORM issue [8544](https://github.com/mikro-orm/mikro-orm/issues/8544) looks similar but is another fault: it is about MikroORM 6, which uses Knex.
- **The toolkit** refuses later repository calls after a failed one. After a failed nested transaction, it asks the server whether the outer one is still open: `scope/TransactionLevel.ts`, `scope/MikroConnectionScope.ts`. `KnexConnectionScope` asks too.
- **For a service:** one more query, `select @@trancount as trancount`, after each failed nested transaction on SQL Server.
- **Not covered:** parallel calls with MikroORM. A write that waits behind the failed call is still sent and saved. So await the calls one after another. Raw queries after a caught error are not covered either.
- **It can go** in part: only the question in `MikroConnectionScope`, when Kysely refuses queries after such an end. `MikroConnectionScope.rollback-only.spec.ts` must then pass. Knex has the same fault, so `KnexConnectionScope` keeps its question. The refusal after a failed call is a decision, see ADR 0001.
- **More:** [Parallel calls with MikroORM on SQL Server](transactions.md#parallel-calls-with-mikroorm-on-sql-server), [ADR 0001](adr/0001-transactions-are-rollback-only.md)

## MikroORM

All entries but the last were seen in MikroORM 7.2.16. The release notes of 7.2.17, the newest release on 2026-12-30, name no fix for them.

### A batch insert mixes up the ids

MikroORM inserts many rows with one statement and gives the returned ids to the objects by position. But SQL Server [does not guarantee the order](https://learn.microsoft.com/en-us/sql/t-sql/queries/output-clause-transact-sql) in which it returns the rows. This is no setting of the server. So an object can get the id of another row, without an error. Children are then saved under the wrong parent. It can happen in every table whose id the database makes. In the measurements it began at about 150 rows, and in some tables at 50. PostgreSQL showed no wrong id.

- **Issue:** not reported yet. A search on 2026-12-27 found none, and the main branch had the same code on that day.
- **The toolkit** numbers the rows of `MikroRepository.insertMany()` on SQL Server. It rewrites the `insert` of MikroORM as a `merge` that returns the number with each id, and puts the answer in the order of the numbers: `insert/withRowNumbers.ts` and `insert/numberedInserts.ts`. When it does not know the form of the statement, or SQL Server refuses the `merge`, it sends the rows one by one.
- **For a service:** the log shows `merge into` in place of `insert into`. When every row brings its own key, nothing changes.
  - 300 rows take about 50 ms in place of 35 ms. One by one they take 1 to 2.5 s.
  - When the rows have different fields, the toolkit first asks the table which columns have a default. Rows that lack a field with a default go in a statement of their own, so their ids come before or after all the others.
- **Not covered:** `em.flush()` and `em.insertMany()` of MikroORM itself.
  - Set `useBatchInserts: false` in the configuration, only for the connection to SQL Server. 300 orders with one line each then took about 2 s, and less than 0.1 s before.
  - This does not help `em.insertMany(Order, plainObjects)`. Give the keys in the service there, or use `insertMany()` of the repository.
  - `KnexRepository.insertMany()` returns whole rows, so each id is right. But the rows can come in another order than the items. Match them by a field.
- **It can go** when MikroORM matches the rows itself. In `MikroRepository.insert-many-ids.sqlserver.spec.ts`, the test whose name starts with "MikroORM alone" expects wrong ids, so it fails then. Other tests there count the statements. They fail when a new MikroORM writes its `insert` in another way and the rows would go one by one.
- **More:** [ADR 0007](adr/0007-row-numbers-for-insert-many-on-sql-server.md), [Ids of `insertMany()`](repositories.md#ids-of-insertmany-with-mikroorm-on-sql-server), [`flush()` and `em.insertMany()`](repositories.md#flush-and-eminsertmany-of-mikroorm-on-sql-server)

### A failed batch insert keeps a part of the rows

`em.insertMany()` with entities sends 300 rows in a statement, or as many as `batchSize` says, and opens no transaction around the statements. When a later one fails, the call rejects, and the rows before it stay. A second try then saves them twice, or fails on them.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit** runs a `MikroRepository.insertMany()` of more than one row in a transaction, unless `scope.transaction()` is open already: `Mikro.repository.ts`.
- **For a service:** all rows are saved, or none, when the call is awaited. The log shows `begin` and `commit` around the insert.
- **Not covered:** `em.insertMany()` called directly. Call it in a transaction.
- **It stays, probably,** also after a fix in MikroORM, because the toolkit cuts large calls at a `batchSize` of its own. `insertMany.parts.spec.ts` tests it.
- **More:** [Insert many rows](repositories.md#insert-many-rows)

### A backslash before a line break is lost

MikroORM writes values into the text of the statement. In T-SQL, a backslash before a line break [continues the line](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-backslash), and the server removes both characters. MikroORM escapes only the quote. So a text of several lines, such as a shell command or Markdown, is stored changed, without an error. A condition with such a text does not find its row.

- **Issue:** not reported yet. A search on 2026-12-27 found none, and the main branch had the same code on that day.
- **The toolkit does not cure this.** On SQL Server it hits `insert()`, `insertMany()` and all updates of `MikroRepository`. `bulkInsert()` stores the text right, and so do JSON columns.
- **In the service:** where such texts can occur, write them with `bulkInsert()`, or with a query of your own that sends them as parameters.
- **To check after an update:** `CHARS_GLOBAL_REGEXP` in `MsSqlPlatform.js` of `@mikro-orm/mssql`. Then save and read a text with `\` before a line break.
- **More:** [A backslash at the end of a line on SQL Server](repositories.md#a-backslash-at-the-end-of-a-line-on-sql-server)

### A subscriber that throws breaks the transaction

A subscriber is a class of the service that MikroORM calls on events. Three events of a transaction are dangerous when it throws:

| Event | What happens |
|---|---|
| `afterTransactionStart` | the connection never comes back to the pool, with the transaction open |
| `beforeTransactionRollback` | the same, and the locks of the transaction stay too |
| `afterTransactionCommit` | `scope.transaction()` rejects, although everything is saved |

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit does not cure this,** because the events run inside MikroORM. After as many failures as the pool has connections, every call waits.
- **In the service:** catch every error inside these handlers. For work after the commit, call it after `scope.transaction()` has resolved.
- **To check after an update:** `begin()`, `commit()`, `rollback()` and `transactional()` in `AbstractSqlConnection.js` of `@mikro-orm/sql`.
- **More:** [Subscribers of MikroORM](repositories.md#subscribers-of-mikroorm)

### A failed write is sent again

An `EntityManager` keeps a write that failed and sends it again with the next `flush()`. So a later, valid write can fail too, or a change that was refused is saved after all. This was cured in toolkit 4.0, which was built with MikroORM 7.2.13.

- **Issue:** not reported yet.
- **The toolkit** runs each call of a `MikroRepository` in an `EntityManager` of its own, made with `em.fork()`: `#inOwnFork()` in `Mikro.repository.ts`.
- **For a service:** two reads return two objects for the same related row. A change to an object that was read is saved only when you pass it to a repository.
- **Not covered:** writes through the `EntityManager` of `scope.getConnection()`.
- **It can go** only as a breaking change, because services now rely on it. `MikroRepository.failed-writes.spec.ts` tests it.
- **More:** [Each call works in its own EntityManager](repositories.md#each-call-works-in-its-own-entitymanager)

## tedious

`tedious` is the driver for SQL Server. Knex uses the version that the service installs. MikroORM brings its own, 20.6.0 with MikroORM 7.2.17.

### A trigger that rolls back spoils the connection

A `BulkLoad` with `fireTriggers: true` runs in a transaction, and a trigger ends it with `rollback transaction`. The load rejects, as it should. But `tedious` still believes that the transaction is open. Every later request on this connection fails with error 3971, also after it went back to the pool. This was seen with `tedious` 20.0.0 and 20.6.0. Whether the server or `tedious` is at fault is not known.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit** sets a savepoint after a load that failed in a transaction, only to see whether the connection still works. When the answer is error 3971, it closes the connection: `closeIfTransactionIsGone()` in `bulk-insert/shared/mssqlBulkLoad.ts`.
- **For a service:** one more round trip after such a failed load. After a trigger that rolled back, the pool opens a new connection. The caller still gets the error of the load.
- **Not covered:** a `BulkLoad` that the service runs itself. With `throw` in the trigger the connection stays usable, but the whole transaction is lost too.
- **It can go** when a connection still works after such a load. To see it, take `closeIfTransactionIsGone()` out and run `load-rolled-back-by-trigger.sqlserver.spec.ts`. Only the line that expects two connections may fail then. Change it to one.
- **More:** [What happens to the connection](bulk-insert.md#what-happens-to-the-connection)

### A `BulkLoad` rounds times to the full second

When a column of a `BulkLoad` is added without a `scale`, `tedious` takes `0`. A `datetime2`, `datetimeoffset` or `time` column then loses its milliseconds, without an error. The code is the same in 20.0.0 and 20.6.0.

- **Issue:** not reported yet. A search on 2026-12-28 found none.
- **The toolkit** gives these columns the scale 7: `FULL_TIME_SCALE` in `bulk-insert/shared/mssqlBulkLoad.ts`.
- **For a service:** nothing changes. `bulkInsert()` stores the milliseconds.
- **Not covered:** a `BulkLoad` that the service runs itself. Give `scale` in `addColumn()` there.
- **It can go** when `bulk-load-values.sqlserver.spec.ts` passes without `FULL_TIME_SCALE`.

### The request timeout counts the whole load

The request timeout of `tedious` runs from the first row of a `BulkLoad` to its end. The time in which the source of the rows rests counts too. So a long load fails with `ETIMEOUT`, after 15 seconds by default with Knex and 60 seconds with MikroORM.

- **Issue:** not reported yet. A search on 2026-12-27 found none.
- **The toolkit does not cure this.** It keeps the timeout of the connection and offers an option.
- **In the service:** give the strategy another `timeout`, or `0` for none. With `0`, a load that waits for a lock of another session has no limit.
- **More:** [A source that is slow or stops](bulk-insert.md#a-source-that-is-slow-or-stops)

### A refused value hides behind another error

When `tedious` 20.0.0 refuses a value in a `BulkLoad`, its error gives a reason such as `Invalid number.`, but no column. Sometimes the caller sees only a bare `AbortError`.

- **Issue:** the pull request [1827](https://github.com/tediousjs/tedious/pull/1827) adds the column and the row. It is merged and came with 20.3.10. The error below it can still show the value.
- **The toolkit** puts the name of the column before the reason and leaves the value out. It also replaces the `AbortError` by the real error: `bulk-insert/shared/mssqlBulkLoad.ts`.
- **For a service:** the message does not depend on the version of `tedious`. An example is `Column "price": Invalid number.`
- **It stays,** although `tedious` names the column itself now. Its error can still show the value, and errors end up in logs. `refused-value.sqlserver.spec.ts` tests all of it.
- **More:** [Which error the caller gets](bulk-insert.md#which-error-the-caller-gets)

## pg

This was seen with `pg` 8.23.1. No fault of `pg-copy-streams` 7.0.0 needs a workaround.

### A cursor waits for ever when the connection is lost

The streams of Knex and Kysely on PostgreSQL use the package `pg-cursor`. When the session is lost during a read, it waits for ever, and the connection does not come back to the pool.

- **Issue:** [2468](https://github.com/brianc/node-postgres/issues/2468) in `node-postgres`, open since 2021.
- **The toolkit** uses a cursor in plain SQL, with `declare` and `fetch`: `stream/cursorRows.ts`.
- **For a service:** streams are three to four times faster than before. Outside a transaction, the toolkit opens one for the time of the read. The session is then `idle in transaction` between two reads, so `idle_in_transaction_session_timeout` can end a slow stream. The log shows `set local cursor_tuple_fraction = 1`.
- **Not covered:** `.stream()` of a Knex or Kysely query. Use `scope.stream()`.
- **It stays, probably,** also after a fix, because it is faster and has the idle limit. `scope-stream.lost-session.spec.ts` tests it.
- **More:** [ADR 0003](adr/0003-streams-read-with-our-own-reader.md), [Which moment the rows show](streams.md#which-moment-the-rows-show)

## GitHub Packages

This is the registry that the toolkit is published to.

### Optional packages look required

The toolkit marks its database packages as optional in `peerDependenciesMeta`. The registry leaves this field out when a package manager asks for the package. So pnpm with `autoInstallPeers`, its default, installs all of them. Seen in toolkit 4.4.0 with pnpm 10.7.0 and 10.34.10.

- **Issue:** [51104](https://github.com/orgs/community/discussions/51104), open since March 2023, looked at on 2027-01-01. Users quote the support of GitHub from December 2025: a fix is not likely soon.
- **The toolkit does not cure this.** The service names the packages it does not use: see [Keep unused packages out](installation.md#keep-unused-packages-out).
- **For a service:** the packages are never loaded. They take space, and a security scanner reports their faults.
- **It can go** when the answer of the registry has the field: `npm view @cleverjs/toolkit peerDependenciesMeta` then prints it.

## Faults that the allowed versions keep out

These are fixed in the libraries, so the toolkit has no code for them. It only needs a version with the fix. Do not lower these versions, and do not force an older one with an override.

| Fault in an older version | Kept out by |
|---|---|
| `tedious` ends the process when it reads a cursor of SQL Server ([410](https://github.com/tediousjs/tedious/issues/410)). Fixed in 20.2.0 | `@mikro-orm/mssql` 7.2.13 or later, which brings a newer one. Knex does not use this cursor |
| `tedious` goes on without encryption when the server refuses it, although the service set `encrypt: true`. It then sends the password readable ([GHSA-wj7m-ffj3-574h](https://github.com/tediousjs/tedious/security/advisories/GHSA-wj7m-ffj3-574h)). Fixed in 20.3.7 | `tedious` 20.6.0 or later with Knex, and `@mikro-orm/mssql` 7.2.17 or later, which brings it |
| MikroORM reports success for a transaction that PostgreSQL has rolled back ([8476](https://github.com/mikro-orm/mikro-orm/issues/8476)). Closed on 2026-10-22 | `@mikro-orm/core` 7.2.13 or later, with the driver package of the same version |
| Kysely loses a connection of the pool each time SQL Server ends a transaction, because the rollback then fails ([2136](https://github.com/kysely-org/kysely/pull/2136)). Fixed in 0.29.7 | `kysely` 0.29.9 or later, also under `@mikro-orm/sql` |

[Raise the MikroORM packages](upgrading-to-4.0.md#raise-the-mikroorm-packages) shows how to check the installed versions.

## Add an entry

Add one in the same commit as the workaround, when one of these is true:

- Code or a rule of the toolkit exists only because a library, a driver or the database behaves wrongly or unexpectedly, and it could go when that changes.
- The toolkit does not cure such a fault, and a service has to work around it.

A choice that would stay the same with perfect libraries is a design choice. It belongs in a [decision record](adr/README.md).

Read an issue before you link it: it must be about this very fault. Copy the template into the section of the package, and add a row to [the table](#all-entries). Leave out a line that has nothing to say.

```markdown
### <The fault, in a few words>

<What goes wrong, and what a user would see without the workaround. One or two sentences.> Seen in <package> <version>.

- **Issue:** <link, its state and the day you looked. The pull request with the fix. Or: not reported yet.>
- **The toolkit** <what it does>: `<file>`. <Or: **The toolkit does not cure this.** Then say what the service must do.>
- **For a service:** <what it costs or changes: time, one more statement, another text in the log, a closed connection.>
- **Not covered:** <where the fault still happens, and what to do there.>
- **It can go** when <the issue is closed by a release, or a test fails>. <What to take out, and which spec must pass then. Or: **It stays** also after a fix, because …>
- **More:** <the decision record or the page with the full reasoning>
```

## When you raise the version of a library

The specs pass while the workaround is there, also when the library is already cured. So a green suite does not say that the code is still needed.

1. **Find the entries of the package** in [the table](#all-entries). For MikroORM, read the entries of Kysely, `tedious` and `pg` too, because MikroORM brings all three.
2. **Look at each issue.** Is it closed, and does the new version contain the fix? For "not reported yet", read the release notes and search the tracker again.
3. **Raise the version and run the whole suite** on PostgreSQL and SQL Server, as [Working on the toolkit](development.md#check-a-change) describes. Two kinds of failures are messages from this page. A `.contract.spec.ts` fails when a detour no longer works. A test that expects the fault fails when the library is cured.
4. **Where the fault seems to be fixed,** and the entry does not say "It stays", take the workaround out and run the specs that the entry names. When they pass, it can go. When they fail, put it back.
5. **Check the lowest allowed version** in `peerDependencies` of `package.json`. A service may still install it. So the workaround can go only when that version has the fix too, or when you raise it.
6. **Update this page in the same commit.** Remove the entry and its row, and change the pages that mention the workaround. For an entry that stays, write the new version, the state of the issue and the day.
