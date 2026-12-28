# ADR 0004 — A stream in a transaction is read alone, and an early stop ends its query

- **Status:** accepted
- **Date:** 2026-12-26
- **Applies from:** 4.1.0

## Context

A transaction has one connection. While a stream reads rows on it, two things can go wrong.

**Code calls something else between the rows,** for example an update for each row. With the streams of the libraries, such a call waited for the connection. Short results had already arrived, so it worked. Large results hung, with Knex on SQL Server from about 100 rows. The README of 4.0 forbade such calls, but nothing stopped them.

**Code stops reading before the last row,** for example with `break` in a `for await` loop. The connection is needed again right after that: for the next call, or for the commit. Version 4.0 read the remaining rows and threw them away. There were two reasons:

- **The connection had to be free.** A next call could hang behind the rows that were still coming.
- **An error in the remaining rows had to be seen.** On PostgreSQL such an error aborts the transaction. The commit then saved nothing, and with MikroORM 7.2.3 it reported success.

This had a price. With a result of a million rows, a `break` after the first row still read the whole million, inside an open transaction.

Since 4.1 the toolkit reads the rows with its own reader (ADR 0003). It can end a query, and it knows when the server has ended it.

## Decision

**While a stream of a transaction is open, every other call of that transaction is refused at once.** The error has the code `ERR_STREAM_OPEN` and says what to do: read the stream to its end, or stop it. This holds for repository methods, `bulkInsert()`, `scope.lock()`, a second stream and a nested transaction, on every database. A refused call has sent nothing, so the transaction can go on. If the same call has already written something, for example the first part of a large `insertMany()`, the transaction rolls back. An `updateOne()` that has only read its row is refused like any other call, and nothing is changed.

The reason is what a transaction is for. It prepares data, and a stream is a read. We found no service that runs another query between the rows. An error at the first run is better than code that works with ten rows and hangs with ten thousand.

**The same holds while a `bulkInsert()` runs,** with the code `ERR_BULK_INSERT_OPEN`. The bulk load holds the connection until its last row. When the source of the insert asked the same transaction for something, the load waited for the row and the row for the connection: on PostgreSQL for ever, on SQL Server until the request timeout of the driver. The toolkit cannot tell a call of the source from a parallel one, so both are refused. The rule is the same for Knex and MikroORM on every database. Where the rows go in batches, the connection is free between two batches, and such a call could work. But the same code would then stop working when the database or the way of inserting changes, so it is refused there too.

**A `bulkInsert()` has the idle limit of a stream:** when its source gives no row for 5 minutes, it fails with `ERR_STREAM_IDLE`. The toolkit cannot refuse every call of a source, for example a raw query. The limit ends these waits too, whatever their cause. With Knex on SQL Server the request timeout of the driver often ends the load before that. It counts the whole load, 15 seconds by default.

**The toolkit never takes a second connection by itself.** Code that has to read and write at the same time opens the stream before the transaction. [Read and write at the same time](../bulk-insert.md#read-and-write-at-the-same-time) shows how.

**A stream that is stopped early ends its query.** The next call and the commit wait until the server has answered that the query is over. With a cursor the toolkit closes the cursor. With Knex on SQL Server it cancels the request.

**An error that the server reported before that still counts.** The reader asks for rows in groups, so the error can belong to a row that the code never took. The transaction is then rollback-only, as with any failed call (ADR 0001). Rows that were never asked for are usually not computed, so an error in them does not happen. A query that has to sort first computes all of them, and then the error comes before the first row.

**There is one exception: a `knex.raw()` query on SQL Server is read to its end.** A raw text can also write, for example `update … output`. Cancelling it would undo a write that the caller believes is done. When the callback throws, the whole transaction is rolled back, so then the raw query is cancelled too. This holds inside a transaction. Outside one, a stopped raw query is cancelled, so do not stream a raw text that writes.

## Alternatives considered

- **Allow other calls between the rows.** We built this first. On PostgreSQL and with MikroORM it worked for any size, with Knex on SQL Server only for about the last 1,500 rows. It needed about 100 lines that made streams and nested transactions wait for each other. Two reviews still found cases where work was rolled back that should have been saved. Nobody needed it, so we removed it.
- **Forbid streams in a transaction.** The simplest rule. A report whose parts must agree could then be read in parts by the last key, in the same transaction. But this needs a unique key, and a query with `GROUP BY` or a sort is computed again for each part. A read that needs a setting of the transaction has the same problem, see ADR 0002.
- **Run the refused call on another connection of the pool.** The toolkit knows when the connection is busy, so it could. But that query would not see what the transaction has written, and nothing would say so. It could wait for a lock that the same transaction holds. The database cannot detect that, because the transaction waits in Node.js. And transactions that each need a second connection can use up the pool and wait for each other.
- **Insert in batches inside a transaction.** Then the source could ask for something between two batches. But every service would give up the bulk load there for a use that nobody has, and one query for each row is slow anyway. `COPY` on PostgreSQL was about four to six times faster than batches in our measurements.
- **Only write the rule in the README.** That was the state of 4.0. Code that breaks the rule passes its tests with a short result.
- **Go on reading to the end after an early stop.** It was right as long as the libraries read the rows. But its price grows with the result, and it holds locks for rows that nobody wants.
- **Cancel the raw query too.** One rule for all queries. But it can lose a write without an error, and we found no way to know whether a raw text writes.

## Consequences

- The loop "read a row, update something" does not work with a stream of the same transaction. Read the rows into an array first, read them in parts, or use one statement such as `UPDATE … FROM`.
- **Code that made such calls with short results now gets an error.** So does a call in parallel with a `bulkInsert()`. With Knex on PostgreSQL it worked with any size, because the driver let it wait for the end of the load. With MikroORM it worked too, because the rows went in batches. The [changelog](../../CHANGELOG.md) names this for 4.1.0.
- **Beside a stream, raw queries are refused only with Knex on SQL Server,** where the toolkit sends them itself (ADR 0005). Elsewhere it does not see them. They run between the rows, and one that fails on PostgreSQL aborts the whole transaction.
- `break` costs one short answer of the server. The size of the result no longer matters, except for `knex.raw()` on SQL Server.
- **A service can see a difference:** an error in rows that the database has not computed yet no longer rolls the transaction back.
- With XACT_ABORT ON, cancelling a request can end the whole transaction on SQL Server. For a query made with the query builder of Knex, the toolkit switches the setting off for that one request. The setting is still not supported, see [Keep XACT_ABORT off](../transactions.md#keep-xact_abort-off).
