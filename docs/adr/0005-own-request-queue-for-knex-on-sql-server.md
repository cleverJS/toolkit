# ADR 0005 — A Knex transaction on SQL Server sends its requests through a queue of its own

- **Status:** accepted
- **Date:** 2026-12-26
- **Applies from:** 4.1.0

## Context

A SQL Server connection runs one request at a time. When code sends a second one, for example with `Promise.all`, it has to wait. Knex 3.3.0 keeps the waiting requests of **all** SQL Server connections of the process in one list. A connection that becomes free takes the last request in that list, also when another connection should have run it ([knex issue 6589](https://github.com/knex/knex/issues/6589)).

So a request of a transaction could run on another connection, outside the transaction. Its row stayed in the table after the transaction had rolled back. We saw this with parallel calls, with a call made while a stream was read, and after the connection was lost.

Knex has a second problem here. When a request is still running, Knex refuses to roll back, and then gives the connection back to the pool. The transaction is still open on it. Later writes on that connection reported success and were never committed.

## Decision

**`KnexConnectionScope` sends the requests of a transaction on SQL Server itself: only on the connection of that transaction, one after another, in the order of the calls.** This includes nested transactions and raw queries through `scope.getConnection()`. The class is `MssqlTransactionCalls`. It replaces the sending methods on the client that Knex creates for that one transaction. Nothing outside the transaction changes.

**A transaction always ends before its connection goes back to the pool.** When the callback returns, the requests that run or wait are finished and then committed. An open stream is ended instead (ADR 0004). When one of these requests fails, ADR 0001 applies. When the callback throws, the running request is cancelled and the waiting ones are refused. A request that comes after the end, or after the connection was lost, is refused with an error whose text says that it was not sent.

PostgreSQL does not need this, because its driver keeps a queue for each connection. MikroORM does not use Knex and does not have this list. What parallel calls do there is in [Rules inside a transaction](../transactions.md#rules-inside-a-transaction).

## Alternatives considered

- **Replace Knex's list for the whole process.** One of our services does this at its start-up, and it is a few lines. But a library must not change Knex for code that does not use the library. It also does not solve the second problem, the refused rollback.
- **Wait for the fix in Knex** ([pull request 6587](https://github.com/knex/knex/pull/6587)). It gives each connection its own list. But it is not merged yet, and it does not solve the refused rollback either.
- **Only write in the README that parallel calls are forbidden.** Where nobody notices the rule, data would still be lost without an error. Knex on PostgreSQL allows such calls, and services use `Promise.all`.
- **Refuse a second call with an error.** Simple and safe. But a service that sends parallel calls would stop working, although most of its calls went well until now. (Weighed when this record was written.) Beside a stream or a `bulkInsert()` we do refuse it, because there a waiting call can hang (ADR 0004).

## Consequences

- Parallel calls in a transaction work, and none of them can end up outside it. They run one after another, so `Promise.all` saves no time there.
- **There are two exceptions, see ADR 0004.** While a stream is open, every other call is refused. While a `bulkInsert()` runs, other repository calls are refused. `bulkInsert()` itself uses the bulk load of the driver on the connection, past the queue, so it fails when another call of the same transaction is already running. Await it alone.
- The code relies on methods of Knex's SQL Server client that are not documented. They are checked when a transaction starts, and `scope.transaction()` fails with a clear error when they are missing. Each new Knex version needs a run of the tests of this part before the toolkit allows it.
- It is about 240 lines. When a released Knex has both fixes, and the tests pass without this class, most of it can go.
- A transaction opened with `knex.transaction()`, and not through the scope, gets none of this, and nothing of ADR 0001 and 0004 either.
