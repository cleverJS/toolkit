# ADR 0002 — A service streams one query without a transaction

- **Status:** accepted
- **Date:** 2026-12-26
- **Applies from:** 4.1.0

## Context

Services export lists that are too large for memory. They need the rows of a complex query one by one, and they send them to an HTTP client that may be slow or may leave.

The first service that needed this opened a transaction, read the rows inside it, and wrote the HTTP answer from there. That mixed the layers: rows could not leave the callback, so the code inside the transaction had to know the HTTP reply. The transaction also stayed open until the client had received the last byte.

At first we believed that this transaction was needed, and compared ways to let a stream live inside it. Then we asked what it protected. The rows came from one statement, and one statement needs no transaction. The transaction was there for one detail: a second query read the column headers, and they had to fit the rows.

## Decision

**`scope.stream(query)` reads one query on a connection of its own. The service opens no transaction.** The call resolves when the first row is there, or when the result is empty. So an error of the query can still become an HTTP 400 or 503. The service returns the stream. The controller sends it and knows nothing of the database. The connection goes back to the pool when the stream ends or fails, when the reader stops it, or when nobody takes a row for five minutes.

**Inside `scope.transaction()` the same method reads on the connection of the transaction.** The rows go into a file or into memory. The stream ends with the callback: who still reads it afterwards gets an error. Rows never leave a transaction as a stream, and while the stream is open the transaction does nothing else (ADR 0004).

We looked through our services for a read that really needs this, and found one. It exports a report from tables with row level security. The database learns who the user is from `SET LOCAL`, and that setting lasts only as long as the transaction. The service reads the rows in the transaction, writes them to a file, and sends the file afterwards.

**A report whose parts must agree is collected first and sent afterwards.** A transaction reads all parts into a file, or into memory when the report is small. It needs an isolation level that shows one moment: `repeatable read` on PostgreSQL, `serializable` on SQL Server. The file is sent after the transaction has ended. The toolkit has no code for this. The recipe is in [Write a report whose parts agree](../streams.md#write-a-report-whose-parts-agree).

## Alternatives considered

- **A second method, `streamTransaction()`.** It would have kept the transaction open until the consumer had taken the last row. Two public transaction methods are harder to explain, and the client would still decide how long a transaction lives.
- **`transaction()` that notices a returned stream and stays open for it.** Two designers proposed it independently, and a prototype passed its tests. But it changes what every caller relies on: `await scope.transaction()` would no longer mean that the data is committed.
- **Sending the HTTP answer inside the callback.** It works without any new code. But it mixes the layers and keeps a transaction with several statements open for the time of the download.
- **Reading page by page.** Each page is a query of its own, so rows can be missed or come twice when the data changes in between. It stays the right way when a read takes many minutes or must go on after a restart. See [Read a very large result](../streams.md#read-a-very-large-result).

## Consequences

- A service that needs only one query has no transaction to manage and no HTTP code in the wrong place.
- **A slow client still holds one connection of the pool** for as long as it reads. Many slow clients at once can use up the pool. There is no limit on the total time, only on the time without movement. A service should limit the size of an export or the number of exports at a time.
- **On PostgreSQL a slow client still holds old row versions.** The toolkit reads through a cursor there, and a cursor needs a transaction, so the toolkit opens one for the read. The service does not see it. The way out for slow clients and busy tables is the file.
- One query shows the data of one moment on PostgreSQL. On SQL Server it depends on the settings of the database and on how the rows are read, see ADR 0003.
- When a stream was stopped or has failed, the caller can only run the query again from the first row.
- A report collected into a file needs disk space and someone to delete the file, also after an error.
