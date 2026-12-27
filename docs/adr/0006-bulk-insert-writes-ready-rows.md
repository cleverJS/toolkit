# ADR 0006 — `bulkInsert()` writes rows that are ready

- **Status:** accepted
- **Date:** 2026-12-27
- **Applies from:** 4.1.0

## Context

`bulkInsert()` exists to load many rows fast. PostgreSQL has `COPY` for this, and SQL Server has `BulkLoad`. Both send the rows in one stream and are many times faster than `INSERT`.

In 4.0 only `KnexRepository` used them by default. `MikroRepository` inserted in batches, unless a service gave it a connection pool or a factory of its own. Such a load could not run inside a transaction of MikroORM.

While we changed this for 4.1, we first promised that `bulkInsert()` stores exactly what `insert()` stores. With MikroORM each row then passed through its entity: `onCreate`, defaults and custom types. The batches used the `INSERT` of MikroORM, which writes the values into the text of the statement. Reviews kept finding rare values that broke the promise. Each cure added code, and one of them replaced the internal driver of MikroORM. We dropped the promise and the code that served it.

## Decision

**A row is ready when `bulkInsert()` gets it.** The `beforeInsert` hook of the repository and the mapper prepare it. Nothing of a MikroORM entity runs. The application checks the data.

**`COPY` and `BulkLoad` are the default for both repositories,** also inside `scope.transaction()`. They run on the connection that Knex or MikroORM holds, so a rollback takes the rows back. For `BulkLoad` with MikroORM the application adds `onCreateConnection: allowBulkLoad` to its configuration.

**Batches of `INSERT` are only for the case that there is no fast way:** the database has none, or with MikroORM a package is missing or `allowBulkLoad` is not set. With Knex a missing package is an error. A developer can also choose them. They send the values as parameters.

**The toolkit does not choose batches because of a table or a value.** For a view or a table with row level security on PostgreSQL, or a missing right on SQL Server, the database gives an error that names the cause. The developer then uses `insertMany()` or chooses the batches.

**All rows of one call have the same fields.** The first row decides. Another set of fields is refused with `ERR_BULK_INSERT_FIELDS`, because `COPY` and `BulkLoad` name their columns once, and a value for another column would be lost without an error.

**The toolkit is responsible for writing plain values of JavaScript correctly:** dates, bytes, arrays, JSON, large numbers, `null`. It is not responsible for the collation of a column, for mixed types in one field, or for defects of the library underneath.

## Alternatives considered

- **Store exactly what `insert()` stores.** It sounds safer. But it makes a fast load depend on every feature of an ORM entity, and Knex has no such features. It cost about 450 lines and 15 to 25 percent of the speed.
- **Switch to batches by itself where `COPY` or `BulkLoad` cannot run.** The insert would work, but take about 4 times as long on PostgreSQL and more than 30 times as long on SQL Server, and nobody would see why.
- **Load every column of the table instead of the same-fields rule.** It keeps a late field. But it takes up to twice the time on a wide table, and it cannot tell a missing field from a `null` that was meant.
- **Values in the text of the statement for batches.** It is not faster with real data: 39 s against 41 s for 200,000 rows of 5 columns on SQL Server. Numbers were rounded beside texts, and a backslash before a line break was lost.
- **A JSON document (`OPENJSON`) for SQL Server.** Faster than batches and slower than `BulkLoad`, so it would only serve the fallback.
- **A connection of its own for `BulkLoad`.** Its rows stay after a rollback, and it waits for ever for a row that the transaction has locked.
- **Insert related objects too.** `COPY` and `BulkLoad` do not return the new ids. Insert the parents first and give their keys.

## Consequences

- 200,000 rows of 5 columns take about 0.4 s with `COPY` and 1.2 s with `BulkLoad`, and about 40 s in batches on SQL Server. A service on SQL Server with MikroORM should add `allowBulkLoad`.
- `BulkLoad` runs no triggers and checks no foreign keys and no `CHECK` constraints, unless `bulkOptions` turns them on. `COPY` ignores a rule (`CREATE RULE`) of PostgreSQL without an error.
- With MikroORM on PostgreSQL, a table with row level security or a view worked in 4.0, because the rows went in batches. Such a repository now has to choose the batches.
- **A custom type that encrypts or hashes a field does not run.** The value is stored as it was given, as in 4.0. Do it in the mapper or the hook, or use `insertMany()`.
- Wrong data can be stored where the application gives it. For example, a related object in place of a text key can be stored as JSON text.
- `allowBulkLoad` wraps one method of the connection, `execSql()`, and reads a private field of a `tedious` request. If a new version changes them, the rows go in batches with a warning. A test in this repository checks both.

**Before you add a cure for a rare value or a shape of a table, ask whose task it is.** It is a task of `bulkInsert()` only when the toolkit itself loses or changes a plain value.
