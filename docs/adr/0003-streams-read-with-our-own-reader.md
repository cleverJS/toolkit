# ADR 0003 — Streams read the rows with our own reader, not with the stream of the library

- **Status:** accepted
- **Date:** 2026-12-26
- **Applies from:** 4.1.0

## Context

MikroORM (through Kysely) and Knex each have a stream of their own, and `repository.stream()` used them until 4.1. We tested what they do when something goes wrong, on PostgreSQL 17.5 and SQL Server 2019:

- **The database connection is lost while the reader is slow.** With Kysely on SQL Server, the read hung or the process ended. On PostgreSQL, the read hung with both libraries, and the pool lost the connection.
- **The reader stops early.** Knex on SQL Server does not cancel the query. It gives the connection back while rows still arrive, and the next query could hang.
- **The reader is slow.** Knex on SQL Server kept the rows in memory: 47 MB for 200,000 short rows.
- **The network has a delay.** On PostgreSQL both libraries ask for 100 rows at a time. With 1 ms each way, 200,000 rows took more than 7 seconds.
- **Nobody reads.** Nothing ends the read, and the connection stays taken.

These are different defects in different places, so each one would need a workaround of its own in every service.

## Decision

**One reader in the toolkit, `RowStream`, serves `scope.stream()` and `repository.stream()` for both libraries, on PostgreSQL and SQL Server.** It keeps rows ready and asks for more when fewer than 500 are left. The connection goes back to the pool only after the server has ended the read, also after an error or an early stop. The reader reaches the database in one of three ways:

| | How the rows come | Why this way |
|---|---|---|
| PostgreSQL, both libraries | a cursor (`declare`, `fetch`) | It is plain SQL, needs no further package, and can be closed at any time |
| SQL Server, MikroORM | the block cursor of the server (`sp_cursoropen`, `sp_cursorfetch`), of the type "fast forward" | Kysely keeps its connection in a private class field, which JavaScript does not let other code read. So we cannot pause or cancel a running request |
| SQL Server, Knex | one request that is paused, resumed and cancelled | Knex gives access to the connection, and one request is the fastest way |

**The number of rows per `fetch` grows.** The first one asks for 1 row, so the first row and an early error come fast. After that the reader measures how fast the server answers, and asks for as many rows as fit in about 50 ms, but 1,000 at most. These two numbers are a choice: a slow query should give its rows soon, and a fast one should not need many round trips.

**A stream has an idle limit.** When nobody takes a row for 5 minutes, it fails with the code `ERR_STREAM_IDLE` and gives the connection back. Five minutes are a choice too: longer than a living client pauses. `scope.stream()` and `repository.stream()` take another limit as `{ idleMs }`. The time the server needs to compute does not count. In a transaction this error does not make the transaction rollback-only.

This is not paging. The query is sent once, and only its rows travel in groups, as they do inside the drivers.

## How fast it is

200,000 rows of about 100 characters, in milliseconds, December 2026:

| | our reader | the stream of the library | ours, 1 ms each way | the library, 1 ms each way |
|---|---|---|---|---|
| MikroORM, PostgreSQL | 343 | 1351 | 1154 | 7621 |
| Knex, PostgreSQL | 353 | 1086 | 1182 | 7736 |
| MikroORM, SQL Server | 495 | 224 | 1370 | 210 |
| Knex, SQL Server | 289 | 260 | 303 | 275 |

A network delay costs time per round trip. The libraries need only one on SQL Server, so the delay does not show there. While its reader pauses, a stream of these rows holds less than 1 MB.

## Alternatives considered

- **Keep the streams of the libraries and repair each defect around them.** We tried it for the lost connection in Kysely on SQL Server, and it worked. But it needs a line in the MikroORM configuration of every service, and each defect needs a repair of its own.
- **`pg-query-stream` or `pg-cursor` on PostgreSQL.** This is what both libraries use. When the session is lost, `pg-cursor` waits for ever and the connection does not come back (node-postgres issue 2468). `statement_timeout` also counts the time of the reader.
- **A T-SQL cursor (`fetch next`) for MikroORM on SQL Server.** We built it first. Its `fetch` returns one row, so 200,000 rows took 2.7 seconds.
- **A block cursor of the type "static".** It would show one moment. But the server copies the whole result into `tempdb` before the first row: that took 0.34 seconds for 200,000 short rows, and grows with the result. We chose the fast first row.
- **Reading page by page with `OFFSET` or by the last key.** Each page is a query of its own. [Read a very large result](../streams.md#read-a-very-large-result) describes it, for reads that take many minutes.
- **No idle limit.** Neither database ends such a session by default. One forgotten stream would take one connection of the pool until the service restarts.

## Consequences

- **MikroORM on SQL Server is slower than before**, about twice, and six times with a network delay of 1 ms each way. In return, the read ends with an error when the connection is lost, and no longer hangs or ends the process. There is no switch back to the stream of the library.
- **With MikroORM on SQL Server, a stream can show changes made after it began.** The server reads the table while the rows are fetched. A report that must show one moment is collected in a `serializable` transaction, see ADR 0002.
- **A cursor takes one select.** On SQL Server it refuses `for json`, `for xml`, `into`, `declare` and a second statement with an error, and takes at most 2,094 parameters. On PostgreSQL the rows of a second statement can be lost without an error.
- **Knex on SQL Server keeps one request open.** While the reader pauses, the server keeps some rows locked and their writers wait, unless READ_COMMITTED_SNAPSHOT is on.
- **Memory is bounded in rows, not in bytes:** at most about 1,500 rows with a cursor and 2,500 with Knex on SQL Server. Do not stream columns of several megabytes.
- **The code uses methods of Knex and Kysely that are not documented.** Each new version of Knex, Kysely, MikroORM or `tedious` needs a run of the stream tests before the toolkit allows it.
- **`tedious` 20.0.0 cannot read the block cursor and ends the process.** `@mikro-orm/mssql` 7.2.13 and later bring a version that can. Do not force an older one. Knex does not use this cursor.
- On MySQL and SQLite, `repository.stream()` keeps the stream of the library, and `scope.stream()` throws an error.
