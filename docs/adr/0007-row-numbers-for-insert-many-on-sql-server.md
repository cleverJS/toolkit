# ADR 0007 — `insertMany()` of `MikroRepository` numbers its rows on SQL Server

- **Status:** accepted
- **Date:** 2026-12-27
- **Applies from:** 4.1.0

## Context

`MikroRepository.insertMany()` returns the primary keys, one for each item. `ids[5]` must be the key of `items[5]`, because a service uses it to save the children of that item.

MikroORM sends many rows in one `INSERT` and reads the new keys from its answer, the `OUTPUT` clause. It gives the first returned key to the first row, the second key to the second row, and so on. SQL Server does not promise this order. [Its documentation](https://learn.microsoft.com/en-us/sql/t-sql/queries/output-clause-transact-sql) says: "SQL Server doesn't guarantee the order in which rows are processed and returned by DML statements using the `OUTPUT` clause." So this is no setting of the server.

The fault needs no special table. A foreign key to a small table was enough: with 300 rows in a new table, 298 keys belonged to other rows. There is no error, and children are saved under the wrong parent. MikroORM 7.2.16 has this fault without the toolkit too. On PostgreSQL we never saw a wrong key.

## Decision

**A key that `insertMany()` returns is always the key of its item.** A key that is right most of the time is of no use. Where the database gives no key, `insertMany()` has none to return: a view with an `INSTEAD OF INSERT` trigger gives `0` for each row.

**The toolkit adds a number to each row and gets it back beside the key.** An `INSERT` can return only columns of the table, and a `MERGE` can return the number too. So the toolkit rewrites the `INSERT` that MikroORM has built:

```sql
insert into [orders] ([code]) output inserted.[id] values (?), (?)
-- becomes
merge into [orders] using (values (?, ?), (?, ?)) as s ([code], [__toolkit_row]) on 1 = 0
when not matched then insert ([code]) values (s.[code]) output inserted.[id], s.[__toolkit_row];
```

The condition `1 = 0` is never true, so this `MERGE` only inserts. The toolkit puts the answer in the order of the numbers and hands it to MikroORM. The values, the types, the connection and the transaction stay the work of MikroORM.

**Rows with different fields stay in one statement where that is possible.** For a field that a row lacks, MikroORM writes the word `default`. A `MERGE` takes this word only for a column of all its rows. So, when the rows differ, the toolkit asks the table which columns have a default. For a column without one, `null` stores the same as `default`, and the toolkit writes `null`. Rows that still differ go in a `MERGE` for each set of fields. The toolkit does not keep the answer: a migration can add a default while the service runs, and `null` would then be stored without an error. It asks only about a table of the current database, because a view or a synonym shows no defaults.

**The toolkit does not guess.** When the `INSERT` has a form that it does not know, or when SQL Server refuses the `MERGE` for this table, each row goes in an `INSERT` of its own. An answer with one row cannot be mixed up.

**This holds only for the call of `insertMany()`.** The `EntityManager`, the driver and every other insert of the service stay as they are. When every row has its key before the insert, MikroORM reads no key back, and its `INSERT` is sent unchanged.

## Alternatives considered

- **Return no ids, or `true` in place of them.** The service could then not save children without a second query.
- **Send fewer rows in one statement.** The fault becomes rare and does not go away: with 100 rows in a statement, 198 of 1,000 keys were still wrong.
- **Send each row in a statement of its own.** This is right, but about 40 times slower. `insertMany()` would then only be `insert()` in a loop.
- **Look at the table first and send the rows one by one only where the order can change.** We tried it for tables that are stored by their identity key. A foreign key to a small table changes the order there too.
- **Sort the returned keys.** When the table is stored by another column, the server also makes the keys in another order. 297 of 300 keys were still wrong.
- **Read the keys with a second query that compares the contents.** The database rounds values, triggers change them, and two rows can be equal.
- **Send every set of fields in a `MERGE` of its own,** without a question to the table. The ids then no longer rose in the order of the items, already with 5 order lines of which some had a note. 300 rows with 8 optional fields took 1.1 s in place of 0.07 s.
- **Offer a driver class for the configuration of MikroORM.** It would also cure `flush()`. But it would change every insert of a service, and the cure of `flush()` belongs in MikroORM.

## Consequences

- An insert of 300 rows takes about 10 to 15 ms longer, 50 ms in place of 35 ms. The question to the table takes about 1 ms for each statement, and only when its rows have different fields.
- When some items lack a field whose column has a default in the database, their ids come before or after all the others, and no longer in the order of the items.
- **`flush()` and `em.insertMany()` of MikroORM still have the fault.** [Repositories](../repositories.md#flush-and-eminsertmany-of-mikroorm-on-sql-server) says what a service can do.
- The toolkit reads a text that MikroORM makes. If a new version of MikroORM writes it in another way, the ids stay right, but the rows go one by one, and that is slow. The tests in `tests/infrastructure/MikroRepository.insert-many-ids.sqlserver.spec.ts` count the statements, so they fail then.
- Some errors of SQL Server name the `MERGE` statement in their text. Their numbers are the same.
- A unique index with `IGNORE_DUP_KEY` drops a duplicate row of an `INSERT` without an error. A `MERGE` reports the duplicate, and nothing is saved.
- **Take this out again when MikroORM gives the right keys itself.** The test in the same file whose name starts with "MikroORM alone" runs MikroORM without the toolkit and expects wrong keys. When it fails, delete `src/infrastructure/insert/` and its use in `MikroRepository.insertMany()`.
