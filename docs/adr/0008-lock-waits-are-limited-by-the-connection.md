# ADR 0008 — The limit for lock waits is a setting of the connection

- **Status:** accepted
- **Date:** 2027-01-01
- **Applies from:** 4.5.0

## Context

`scope.lock(name, { waitMs })` limits the wait for a named lock. A later write in the same transaction can still wait for a row that somebody else holds. On PostgreSQL that wait has no end by default. We measured it on PostgreSQL 18 and SQL Server 2019, with both libraries: after a granted lock with `waitMs: 200`, an update waited for as long as the other transaction held the row.

A service wrote its own wrapper for this. It sends `set local lock_timeout = '5s'` at the start of a transaction and turns the error into an answer for the user. It asked for an option of `scope.transaction()` that does the same.

## Decision

**The toolkit gets no option for it.** The limit is set where the service connects: `lock_timeout`, a setting of PostgreSQL that the driver `pg` sends when it opens a connection. Knex and MikroORM pass it on. [Limit the wait for a row](../transactions.md#limit-the-wait-for-a-row) shows how.

**The toolkit recognizes the error.** `isLockTimeout()` is true for the error of the database and for a named lock that was not granted in time.

## Alternatives considered

- **An option of the transaction, `scope.transaction(fn, { lockWaitMs })`.** On PostgreSQL it would do no more than one `set local`, which a service can send itself. On SQL Server it would need much more: a `set lock_timeout` that goes out as a normal query lasts only for that query, so the toolkit would have to send it past Knex and Kysely, and take it back before the connection returns to the pool. It would also protect only the transactions that somebody remembered to give the option.
- **Let `scope.lock()` keep its limit for the rest of the transaction.** Then `waitMs` would mean two things, and a service that waits long for the lock would also wait long for each row.

## Consequences

- One line protects every query of the service, also the writes outside a transaction.
- The limit counts for each wait and not for the transaction as a whole.
- A transaction that needs another limit sets it itself, with `set local lock_timeout`.
- On SQL Server the request timeout of the driver remains the only limit. It also ends a query that works for a long time without waiting for anybody.
