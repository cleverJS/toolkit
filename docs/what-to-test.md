# What to test when you change the toolkit

The worst faults that were found before 4.1.0 passed the whole suite. A large insert lost rows without an error, and `insertMany()` gave the ids of other rows. So a green suite says that what the specs cover still works. It does not say that a new change is right.

The specs show what is tested already. This page says what they do not show: which questions found the faults, and which of them to ask for which change. When a fault is found by a question that is not here, add the question in the same commit as the fix.

How to run the suite is in [Working on the toolkit](development.md#check-a-change).

- [Questions for every change](#questions-for-every-change)
- [What to try for which change](#what-to-try-for-which-change)
- [What is not worth a test](#what-is-not-worth-a-test)
- [Before a release: a long load](#before-a-release-a-long-load)
- [What nobody has tested yet](#what-nobody-has-tested-yet)

## Questions for every change

Ask them on both libraries and on both databases. Many faults show on one of the four only.

1. **What is in the table?** Read it through another connection, also after an error. A test that looks only at the returned value misses rows that are lost, and rows that stayed although the call failed.
2. **Is the connection clean?** Make the pool one connection large and use it again after the call, above all after a failed one. It must have no open transaction, no lock and its old isolation level.
3. **Is the answer in the right place?** With MikroORM, `ids[5]` must be the id of `items[5]`. With Knex, each returned row must hold its own id, but on SQL Server the rows may come in another order. Try it on a table that SQL Server stores by another column than the id.
4. **Do two ways give the same?** Send one input through `insertMany()` and `bulkInsert()`, and one condition through `findAll()` and `stream()`. Then compare the results, apart from the differences that [Streams](streams.md#stream-one-table) names. You need no expected value for this, so it also finds what you did not think of.
5. **Does the size matter?** MikroORM cuts a large insert after 300 rows. The toolkit cuts after 1,000 rows, or at 2,098 values on SQL Server. Test above each limit that your change touches. Leave optional fields out of some rows, but not of others.
6. **Are the values ordinary ones only?** Try a text of several lines with a backslash before the line break, a search text with `_` and `%`, a quote, a `Date` with milliseconds, a list, and `true` in a JSON column. Read each one back.
7. **Who else uses the pool?** Run other calls beside the one you test, also through `knex.transaction()` or the `EntityManager` directly. A service does that.
8. **How else can it end?** The caller stops early, or nobody awaits the call. A callback rejects without a value. A hook, a mapper or a subscriber throws. The connection is lost before, during or after the commit.
9. **Does it work with the entities of a real service?** That means a key over several columns, a column with another name, a column shared by a field and a relation, a collection, a default value in the class, and a JSON column.
10. **Does a setting of the library change it?** Change one at a time, as `MikroRepository.changed-settings.spec.ts` does. `disableIdentityMap`, `resultCache` and `replicas` of MikroORM each found a fault.

**Then see the new test fail.** Take the fix out, or break the line that the test guards, and run it. A test that was never red may check nothing. One test here had the right name and could not fail, because its rows had too few fields to reach the limit.

## What to try for which change

The specs are in `tests/infrastructure/`. A name in the table is a part of the path, and vitest takes several at once:

```bash
pnpm vitest run scope-stream RowStream knexRows
```

Do not write a `*`. Vitest does not know it, and leaves that name out without a word when another name fits. Run the named specs first and the whole suite at the end.

| You change | Specs to run first | Try as well |
|---|---|---|
| `scope/`: transactions, nested ones | `ConnectionScope rollback-only transaction scope-stream.other-calls calls-beside-bulk-insert` | a killed session at each step. A nested transaction that fails, and whose error is caught. A late call that nobody awaits. An isolation level, and the next call on the same connection |
| `scope/`: named locks | `ConnectionScope.lock takeTransactionLock` | a waiting call, a timeout, a holder that dies, a lock taken in a nested transaction that rolls back |
| `stream/` | `scope-stream RowStream knexRows MikroRepository.stream- stopped-stream` | stop early, never read, read slowly, each also with a result without rows. A lost connection in the middle. A commit right after the stream. The same rows as `findAll()` |
| `bulk-insert/` | `bulk-insert shared-columns large-insert` | a source or a hook that fails at a late row. A refused value. Each type, read back with `findAll()`. Then the next call on the same connection |
| `insert/` and `insertMany()` | `insertMany.parts insert-many large-insert uneven-rows numberedInserts` | 1, 300, 301, 1,000, 1,001 and 2,500 rows. Rows with at least five fields, and not the same ones in each. A refused last row: no row may stay |
| the other methods of a repository, hooks, mappers, names, conditions, keys | `KnexRepository. MikroRepository. primary-key mapper` | a renamed column, a shared one, a key over several columns. A condition that fits two rows or none. `null` and an empty list. The call inside and outside a transaction |
| `database-errors.ts` | `database-errors` | the same error inside a `TransactionRolledBackError` |
| `src/utils/` | `tests/utils`, for `helpers/streams.ts` also `bulk-insert` | |
| the version of a library | `.contract` | [the steps on the page of the workarounds](library-workarounds.md#when-you-raise-the-version-of-a-library) |
| exports, types, `package.json` | `optional-peers.contract` | `pnpm build`, then `check:types`, `check:peers` and `check:esm` |

The helpers in `tests/infrastructure/support/` save work: `ledger.ts` and `knexLedger.ts` make the tables and the scope for each library, `calls.ts` waits and collects errors, and `mssqlSessions.ts` ends a session of SQL Server.

## What is not worth a test

First ask who meets the case in an ordinary service. A fault in ordinary use gets a fix and a test. A case that needs a rare coincidence in time, or a setup that nobody has, gets neither. Do not add code for it.

Not every fault is ours either. When Knex, MikroORM or a driver does the same without the toolkit, write it down in [Library workarounds](library-workarounds.md).

## Before a release: a long load

Do this when transactions, streams or inserts have changed. Single tests do not find what needs many calls at once and a lost connection.

The program is in `scripts/load/`. Twelve callers share a pool of five connections. They run transactions, streams, inserts, updates and locks at the same time, and some of them fail on purpose. Meanwhile the program ends sessions and cuts connections, several times a second. A ledger keeps what each caller was told. Every 15 seconds the load rests, and the ledger is compared with the tables.

Build the toolkit, start the test databases, and give each library nine minutes on each database:

```bash
pnpm build
node --expose-gc scripts/load/load.mts --lib mikro --db postgresql --seconds 540 --seed 1
node --expose-gc scripts/load/load.mts --lib knex --db postgresql --seconds 540 --seed 1
node --expose-gc scripts/load/load.mts --lib mikro --db mssql --seconds 540 --seed 1
node --expose-gc scripts/load/load.mts --lib knex --db mssql --seconds 540 --seed 1
```

Then run each of the four for one minute with `--calm`. Only this shows reliably that the toolkit closes no connection by mistake: in the other runs such a connection mostly looks like one that the program has cut.

It needs Node.js 22.18 or later, which runs TypeScript files by itself. The addresses come from `.env.test`, and variables of the shell win. The program ends sessions, so it refuses a server on another machine. Its tables are called `toolkit_load_*`, and it drops them at the end. The two libraries can run on one database at the same time.

| Option | Meaning |
|---|---|
| `--seed 7` | other choices. Take a new number for each release. The same number repeats the choices, but not the moments in which they meet |
| `--only lock,changes` | these operations only. A wrong name prints the list |
| `--calm` | no session ends and no connection is cut |
| `--beside-plain` | with Knex: other code runs `knex.transaction()` with parallel calls. Single calls are left out, because they [can lose rows there](transactions.md#connections-with-an-open-transaction-in-the-pool). It does not check the pool and the sessions at rest, and a lost or busy connection counts as normal, because the plain code can cause both |
| `--dist tmp/fault` | another build than `dist/` |

The exit code is 0 when all was right, 1 for a violation, and 2 when the run could not start or was stopped.

**Read a violation.** Each line names the broken promise, the operation, the difference, the last request and the error of the caller:

```text
- [saved-but-not-in-the-table] large insertMany 433-s7-42, at 16.1 s: 1 of 2355 rows missing (seq 0); step "insertMany 2355, batchSize 170", commit sent, answer ok ; the caller got no error
```

Here `s7` is the seed. An `unknown` call is no violation: its connection was lost after the commit was sent. It may be saved or not, but never in part.

1. Suspect the program first. Every report of its long runs before 4.1.0 was a mistake of its own. For example, it had misread when a connection was lost, or `pg` waited for ever on a connection that the program had cut.
2. Run it again with `--only` and the operation, then with `--calm`. This shows whether the fault needs the other calls or a lost connection.
3. Cut it down to a small probe without the program. That probe becomes the spec of the fix.

**When you change the program,** check its types with `pnpm exec tsc -p scripts/load`. Then prove that it still sees faults. Copy `dist/` to `tmp/fault`, which git ignores, put one fault into the copy, and run it for 20 seconds with `--dist tmp/fault`. The last one needs a minute:

| Fault, in `infrastructure/` of the copy | It must report |
|---|---|
| a large `insertMany()` leaves out one row and returns an id for it: `#sendParts()` of the repository | `saved-but-not-in-the-table` |
| `transaction()` resolves although the commit failed: `scope/*ConnectionScope.js` | `success-without-a-confirmed-commit` |
| a failed read ends the stream without an error: `stream/RowStream.js` | `stream-ended-early-without-an-error` |
| a stream that is stopped keeps its connection: `stream/RowStream.js` | `connection-not-given-back` |
| with `--only lock`, `lock()` returns without a lock: `scope/takeTransactionLock.js` | `counter-lost-an-addition` |
| with `--only lock`, `lock()` refuses at once and does not wait: `scope/takeTransactionLock.js` | `unexpected-error` |
| on SQL Server, the level of a transaction stays on the connection: `#restoreLevel()` in `scope/KnexConnectionScope.js` | `isolation-level-left-on-the-connection` |
| with `--beside-plain` on SQL Server, a connection with an open transaction is used: `scope/takeConnection.js` | `saved-but-not-in-the-table` |

**The last run** was on 2026-12-31, before 4.3.0: nine minutes for each library on each database, and one minute of each with `--calm`. The long runs compared 42.9 million rows after about 207,000 saved calls, with 2,951 ended sessions and 6,382 cut connections. No row was wrong.

## What nobody has tested yet

4.1.0 was tested with Node.js 26, PostgreSQL 18 and SQL Server 2019. Take a line out when you have tested it:

- Node.js 22, the lowest supported version. The release workflow runs the suite on 24
- SQL Server in another version than 2019, and PostgreSQL 17, the lowest supported version
- MySQL with a real server: only the statements for it are tested
- times in a process that does not run in UTC: only `bulkInsert()` and the conditions of `stream()` have specs that compare them
- read replicas that are really behind: the tests use a second database in place of one
- encrypted connections, a restart of the server and a full disk during a load
