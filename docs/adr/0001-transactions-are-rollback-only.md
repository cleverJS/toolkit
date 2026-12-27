# ADR 0001 — A failed repository call makes the transaction rollback-only

- **Status:** accepted
- **Date:** 2026-12-20, written down on 2026-12-26
- **Applies from:** 4.0.0

## Context

Code inside `scope.transaction()` sometimes catches an error of a repository call and goes on, for example to log that an audit row could not be saved. What happened to the rest of the transaction then depended on the database, and in some cases the caller was told something untrue.

We measured it on PostgreSQL 17.5 and SQL Server 2019. The callback made two writes. The second one failed, and the code caught its error. In some runs a third write followed:

| Database and error | What was saved | What the caller saw |
|---|---|---|
| PostgreSQL, any error, no third write, MikroORM 7.2.3 | nothing | success |
| PostgreSQL, any error, no third write, MikroORM 7.2.13 | nothing | an error at the commit |
| PostgreSQL, any error, a third write | nothing | the error of the third write, `25P02` |
| SQL Server, a unique, foreign key or length error, a third write | the first and the third write | success |
| SQL Server, a deadlock or a conversion error, a third write | only the third write | an error at the commit |

The databases work differently here:

- **PostgreSQL** aborts a transaction at its first error. It answers the later `COMMIT` with a rollback, and reports no error. MikroORM 7.2.13 notices this and throws an error itself.
- **SQL Server** goes on after most errors. After a deadlock or a conversion error it ends the transaction. Statements that are sent later are then committed one by one, outside any transaction.

So the same service code saved nothing, a part, or the wrong part, depending on the database and on the kind of error.

## Decision

**A transaction in which a repository call failed with a database error can only be rolled back.** The error reaches the caller of the repository unchanged. Later repository calls of that transaction send nothing and throw `TransactionRolledBackError`. If the callback catches the error and returns, `scope.transaction()` rolls back and throws `TransactionRolledBackError` with the first error as its `cause`. If the callback throws, the caller gets that error unchanged.

**A nested `scope.transaction()` is the way to survive an error.** It is a savepoint. When it fails, it throws, and the outer callback catches the error outside of it. Only the work of the nested transaction is rolled back, and the outer one goes on. There is one exception: when SQL Server has ended the whole transaction, the outer one can only be rolled back too.

An answer of the toolkit about the data does not count, for example "not found" from `updateOne()`: the database reported no error. So "update the row, and insert it when it is not there" still works. Since 4.1 the toolkit also refuses calls. A call beside an open stream or a running `bulkInsert()` does not count: it has sent nothing, and when the code catches the error, the transaction commits without that call (ADR 0004). A statement that is refused because the callback has already returned does count, and the transaction rolls back.

The rule is the same for MikroORM and Knex, and for PostgreSQL and SQL Server. Spring works the same way: it rolls back and throws `UnexpectedRollbackException`, so that the outer caller learns of it.

The exact list of errors that count is in [Transactions](../transactions.md#which-errors-make-a-transaction-rollback-only).

## Alternatives considered

- **Leave it to the database.** No work and no breaking change. But a service that is tested on one database behaves differently on the other, and data can be saved in part without an error.
- **A savepoint around every repository call.** Code could then catch any error and go on. But each call would cost two more round trips, and it does not help on SQL Server after a deadlock or a conversion error: these end the whole transaction with all its savepoints. (Weighed when this record was written, not at the time of the decision.)
- **`SET XACT_ABORT ON` on SQL Server.** It ends the transaction at any error, much like PostgreSQL. But the statements that follow are then committed one by one, which is the worst of the cases above. It would also make savepoints useless.
- **Only write in the README that errors must leave the callback.** Nobody notices when the rule is broken, because the call can report success.

## Consequences

- When every call is awaited and all errors of raw queries leave the callback, `await scope.transaction()` without an error means that its repository work is saved, except the work of a nested transaction that failed and was caught, and a call that was refused and whose error was caught (ADR 0004).
- An error means that nothing was saved, with three exceptions. The connection can be lost during the commit itself. With MikroORM on SQL Server, a parallel call can be saved outside a transaction that the server has ended. And so can a raw query that is sent after such an error was caught.
- **It was a breaking change.** Code that caught a repository error in a transaction and went on now fails. [Upgrading to 4.0](../upgrading-to-4.0.md) shows how to find such places.
- An error handler that looks for a class or a code of the database must also look into `cause`.
- **Queries sent through `scope.getConnection()` are not covered.** They go through MikroORM or Knex directly, so the toolkit does not see their errors. When the code catches such an error, the table above applies again. Do not catch it inside the transaction. All such cases are in [What rollback-only does not cover](../transactions.md#what-rollback-only-does-not-cover).
- Each nested transaction costs a savepoint. Use it where an error is expected, not around every call.
