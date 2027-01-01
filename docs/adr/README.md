# Decision records

Each file here (an ADR, architecture decision record) explains one decision about the toolkit: what the problem was, what was chosen, what else was considered, and what the choice costs. Read one when you are about to change that part, or when you want to know why it works the way it does. To learn how to use the toolkit, read the [pages in `docs/`](../../README.md#documentation) instead.

## Index

| ADR | Decision |
| --- | --- |
| [0001](0001-transactions-are-rollback-only.md) | A transaction in which a repository call failed can only roll back, also when the code catches the error |
| [0002](0002-stream-of-one-query-without-a-transaction.md) | A service streams one query without opening a transaction, on a connection of its own |
| [0003](0003-streams-read-with-our-own-reader.md) | Streams read the rows with a reader of the toolkit and not with the stream of Knex or Kysely |
| [0004](0004-early-stop-ends-the-query.md) | While a stream or a `bulkInsert()` runs, a transaction refuses every other call, and a stream that is stopped early ends its query |
| [0005](0005-own-request-queue-for-knex-on-sql-server.md) | A Knex transaction on SQL Server sends its requests through a queue of its own |
| [0006](0006-bulk-insert-writes-ready-rows.md) | `bulkInsert()` writes rows that are ready, with `COPY` or `BulkLoad`, and runs nothing of an ORM entity |
| [0007](0007-row-numbers-for-insert-many-on-sql-server.md) | `insertMany()` of `MikroRepository` numbers its rows on SQL Server, because MikroORM gives the new ids to the wrong rows there |
| [0008](0008-lock-waits-are-limited-by-the-connection.md) | How long a write waits for a row is a setting of the connection, and the toolkit has no option for it |

## Conventions

- **Write a record for a decision that had real alternatives.** A choice with only one sensible way needs none.
- **One decision per file,** named `NNNN-<short-slug>.md`. Take the next free number, and add the record to the index in the same change.
- **The parts are** Context, Decision, Alternatives considered, Consequences. Above them stand the status, the date and the version from which the decision applies.
- **Write only reasons and alternatives that somebody gave.** Where a reason was never written down, ask. A guessed reason is worse than none, because the next reader relies on it.
- **An accepted record is not rewritten.** To change a decision, add a new record. Set the status of the old one to `superseded by ADR NNNN`, with a link. Typos and broken links may be corrected in place.
