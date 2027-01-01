# Transactions

Some writes belong together: an order without its lines must never be saved. A database transaction guarantees that, but usually every service and repository on the way has to accept the transaction object and pass it on.

`scope.transaction()` removes that work. Every repository call made inside its callback runs in the transaction, and the services in between do not know about it. The **scope** is the object that keeps track of the open transaction and gives each repository the right connection. There is one class for each library, `KnexConnectionScope` and `MikroConnectionScope`.

```typescript
await scope.transaction(async () => {
  const created = await orderRepo.insert(order)
  await lineRepo.insert({ ...line, orderId: created.id })
})
// Both rows are saved. If something had thrown, neither would be.
```

When the callback returns, the transaction commits. When it throws, the transaction rolls back, and the caller gets the same error.

So always throw an error object. A callback can also reject without one, for example through a plain `reject()`. The transaction rolls back and rejects then too, but the caller does not learn the reason. With Knex it gets the error `Transaction rejected with non-error: undefined`, on SQL Server also in place of `null`, `0`, `false` and an empty text. With MikroORM it gets the value itself.

With Knex on PostgreSQL, a lost connection hides the error of the callback. When the connection was lost before the callback threw, the caller gets the error of the connection.

These rules prevent lost data. The sections behind the links give the reasons:

- **A caught database error does not let the transaction commit.** It can then [only roll back](#rollback-only).
- **To go on after an error,** run that step in a [nested transaction](#go-on-after-an-error).
- **Await every call, one after another.** Do not use `Promise.all` [inside a transaction](#rules-inside-a-transaction).
- **Raw queries, and transactions that the toolkit did not open,** are [not covered](#what-rollback-only-does-not-cover) by this protection.
- **To repeat a transaction after a deadlock,** run the [outermost one](#retry-a-deadlock) again.
- **On PostgreSQL, a write can wait for another transaction for ever.** Set [a limit](#limit-the-wait-for-a-row).

SQL Server ends a transaction in cases where PostgreSQL does not. If the service uses it, read [that section](#sql-server) too.

## Use a transaction in a service

A service takes the scope and its repositories in the constructor. It opens the transaction where the unit of work begins:

```typescript
import { IConnectionScope, IRepository } from '@cleverjs/toolkit'

class OrderService {
  constructor(
    private readonly scope: IConnectionScope,
    private readonly orderRepo: IRepository<Order, 'id'>,
    private readonly lineRepo: IRepository<OrderLine, 'id'>
  ) {}

  async place(customerId: number, lines: { product: string; quantity: number }[]): Promise<Order> {
    return this.scope.transaction(async () => {
      const order = await this.orderRepo.insert({ customerId, status: 'new' })
      await this.lineRepo.insertMany(lines.map((line) => ({ ...line, orderId: order.id })))
      return order
    })
  }
}
```

`transaction()` returns what the callback returns. The callback may also call other services: their repository calls join the same transaction.

### Share one scope between the repositories

Create one scope for each database when the service starts. Give that same instance to every repository of the database, and to every class that opens a transaction:

```typescript
import { KnexConnectionScope, KnexRepository } from '@cleverjs/toolkit/knex'

const scope = new KnexConnectionScope(db) // db is the knex instance of the service

const orderRepo = new KnexRepository<Record<string, unknown>, Order, 'id'>(scope, orderMapper, {
  table: 'orders',
  primary: ['id'],
  conditionRegistry,
})
const lineRepo = new KnexRepository<Record<string, unknown>, OrderLine, 'id'>(scope, lineMapper, {
  table: 'order_lines',
  primary: ['id'],
  conditionRegistry,
})

const orderService = new OrderService(scope, orderRepo, lineRepo)
```

With MikroORM, the scope is `new MikroConnectionScope(orm.em)`, and the rest is the same. [Repositories](repositories.md) explains the mappers and the other options.

A service with two databases and MikroORM must give each ORM a `contextName` of its own in `MikroORM.init()`. Without it both have the name `default`. The calls for one database then run in the open transaction of the other one.

One instance serves all requests of the process. Each `transaction()` call has its own context (`AsyncLocalStorage` of Node.js), so requests that run at the same time do not see each other's transactions. With MikroORM this also fits `RequestContext`: MikroORM then finds the `EntityManager` of the request behind `orm.em` by itself.

> [!WARNING]
> With Knex, a repository built on another scope instance does not take part in the transaction, and nothing reports it. Its writes go through another connection, are saved at once, and stay after a rollback. If such a write needs a row that the transaction has locked, the request waits for itself. The same happens with MikroORM when the other scope was built on a fork of the `EntityManager`.

Two MikroORM scopes built on the same `orm.em` are the exception. They share their transactions, because MikroORM itself keeps track of them. But the second scope does not know about the transaction: its `isInTransaction()` returns `false`, and its `lock()` throws. So use one instance there too.

### Choose the isolation level

Without an option, the transaction uses the default level of the connection. Both PostgreSQL and SQL Server use `read committed` unless it was changed. Another level is an option:

```typescript
await scope.transaction(
  async () => {
    // ...
  },
  { isolationLevel: 'serializable' }
)
```

The values are `'read uncommitted'`, `'read committed'`, `'repeatable read'` and `'serializable'`. Set the level on the outermost transaction. On a nested one it is ignored without an error.

At `read committed`, a transaction does not stop two requests from reading the same old value and then both writing. When a write depends on what was read before, take a [named lock](named-locks.md).

## Rollback-only

Code sometimes catches a database error inside a transaction and goes on, for example because an audit row is not important. Left to the database, the result differs. PostgreSQL then saves nothing. SQL Server saves everything but the failed call after most errors. After some errors it undoes the earlier work and saves only what comes later.

The toolkit makes the result the same everywhere. When a repository call fails with a database error, its transaction becomes **rollback-only**: it can no longer commit.

```typescript
import { TransactionRolledBackError } from '@cleverjs/toolkit'

try {
  await scope.transaction(async () => {
    await orderRepo.insert(order)
    await auditRepo.insert(entry).catch((error) => logger.warn(error)) // say this fails on a unique key
  })
} catch (error) {
  // Nothing was saved, not even the order.
  // error is a TransactionRolledBackError, error.cause is the unique-key error.
}
```

What happens, step by step:

1. **The failed call** throws its error unchanged.
2. **Every later call** of that transaction throws `TransactionRolledBackError` at once and sends nothing. This includes `scope.lock()`, `scope.stream()` and a nested `scope.transaction()`. Calls that were already running are not stopped.
3. **When the callback returns,** the transaction rolls back, and `scope.transaction()` throws `TransactionRolledBackError`.
4. **When the callback throws instead,** the transaction rolls back, and the caller gets that error.

The `cause` of a `TransactionRolledBackError` is always the first error of the transaction. The functions in [Database errors](database-errors.md), such as `isUniqueViolation()`, look into it for you.

So the caller can rely on this:

- **`await scope.transaction()` resolved:** every repository call that you awaited and that returned without an error is saved. If the callback caught an error, the step that failed can be missing: a nested transaction, a [refused call](#rules-inside-a-transaction), or a call that failed before it sent anything. The errors that let a transaction commit are [listed below](#which-errors-make-a-transaction-rollback-only).
- **It threw:** nothing was saved. If the connection was lost during the commit itself, nobody can tell, so check the data before you repeat the work. With MikroORM, everything is saved too when a [subscriber](repositories.md#subscribers-of-mikroorm) throws in `afterTransactionCommit`. The other exceptions come from breaking a rule on this page: [parallel calls](#parallel-calls-with-mikroorm-on-sql-server) with MikroORM on SQL Server, and [raw queries](#what-rollback-only-does-not-cover) sent after a caught error.

### Go on after an error

To survive the failure of one step, run the step in its own `scope.transaction()` and catch the error outside it:

```typescript
await scope.transaction(async () => {
  await orderRepo.insert(order)
  try {
    await scope.transaction(() => auditRepo.insert(entry)) // the nested transaction
  } catch (error) {
    logger.warn(error) // only the audit row is rolled back
  }
  await lineRepo.insert(line) // runs, and is saved together with the order
})
```

A **nested transaction** is a `scope.transaction()` called inside another one. In the database it is a savepoint, a point to which a part of the work can be rolled back. Only the work of the nested transaction is undone when it fails, and the outer one does not become rollback-only. When the nested one succeeds, its work is saved with the outer transaction, not before.

Catch the error outside the nested transaction, as in the example. If the nested callback catches it and returns, the nested `scope.transaction()` throws `TransactionRolledBackError`.

Each nested transaction costs a savepoint, so use one where you expect an error, not around every call.

On SQL Server, a few errors, such as a deadlock, end the outer transaction too. See [Errors that end the whole transaction](#errors-that-end-the-whole-transaction).

### Which errors make a transaction rollback-only

A failed call affects the innermost transaction it runs in. These errors count:

- **`KnexRepository`, all methods except `stream()` and `bulkInsert()`:** any error of a query that the repository made. This includes errors that knex raises before it sends the query, for example `Undefined binding(s)`.
- **`MikroRepository`, all methods except `stream()` and `bulkInsert()`:** every `DriverException`, the class of all database errors in MikroORM.
- **`stream()` of a repository and `scope.stream()`:** any error of the query.
- **`bulkInsert()`:** any error once the rows are being sent. This includes an error of the source, a hook, the mapper or the strategy at a later row, and a row with other fields than the first one.
- **`scope.lock()`:** any error, also a lock that was not granted and a wrong argument. Only a refusal with one of the two codes below does not count.

These do not count. When the code catches them, the transaction can commit:

- **What a repository reports about the data,** such as `Entity to update not found` from `updateOne()`. The database reported no error, so "update it, or insert it when it is not there" works.
- **An error of a mapper or a hook** outside `bulkInsert()`. The mapper also converts the row that a write returns. When it fails there, the row is already written, and the commit saves it.
- **An error of `bulkInsert()` before it sends anything:** the source fails before it gives a row, or a hook or the mapper fails on the first row.
- **A value that MikroORM refuses before it sends the query,** for example a missing required field (`ValidationError`). With Knex the database refuses such a row, so there the error counts.
- **A call that the toolkit refuses** with `ERR_STREAM_OPEN` or `ERR_BULK_INSERT_OPEN`, and a stream that ends with `ERR_STREAM_IDLE`.
- **An error that your own code throws** and catches inside the callback.

If you inspect `cause` yourself, its class depends on the call. It is a `DriverException` for most methods of `MikroRepository`. For `stream()`, `bulkInsert()` and all methods of `KnexRepository` it is the error of the driver, or of the source or strategy that failed. For a lock that was not granted it is a `LockNotGrantedError`. When SQL Server returns several errors for one statement, it is the first of them.

### What rollback-only does not cover

The toolkit sees only its own calls, in transactions that a scope opened. In the cases below the rules of the database apply again. Let the error leave the callback there, and never catch it inside the transaction. When a raw query may fail, put it into a nested `scope.transaction()` and catch the error outside that one, as in [Go on after an error](#go-on-after-an-error).

- **Raw queries.** These are queries that you send through `scope.getConnection()`, `em.execute()`, `em.getKysely()` or `getKysely()` of a repository. Their errors do not make the transaction rollback-only. They are also still sent when the transaction already is.
- **Methods that you add in a subclass of a repository,** as far as they send queries of their own. Calls to the inherited methods are covered.
- **Transactions that the toolkit did not open.** See below.

**`knex.transaction()` called directly.** Every `KnexRepository` call inside it runs outside that transaction, on another connection. Knex does not tell the scope about its transactions. Use `scope.transaction()`.

**`orm.em.transactional()` or `em.begin()` called directly.** `MikroRepository` calls run in that transaction, but no call makes it rollback-only. These protections are missing too:

- An open stream does not end with the transaction.
- A call beside a running `bulkInsert()` is not refused, but waits. When the source of the insert makes that call, both wait until the idle limit ends them.
- After a failed nested transaction, nothing checks whether SQL Server has ended the outer one.
- `insertMany()` with more than one row opens a nested transaction there. Run no other call beside it: when the insert fails, its rollback can also remove rows that the other call has saved.
- Lazy loading on what a call returned does not work after the transaction has ended.

**A custom class that implements `IConnectionScope`** and opens transactions with these library functions has the gaps of this list. With Knex on SQL Server, its calls are also not kept [on one connection](#unfinished-calls-with-knex). To close the gaps, let its `transaction()` call the one of a `MikroConnectionScope` or `KnexConnectionScope`. While that is running, let `getConnection()` return the connection of that scope.

## Rules inside a transaction

A transaction has one connection, and the connection does one thing at a time. Most of these rules follow from that.

**Let a database error leave the callback, or rethrow it.** Catching it does not save the rest. To go on, use a [nested transaction](#go-on-after-an-error).

**Await every call.** The callback can return while a call that nobody awaits is still working. For example, `updateOne()` sends a read and then a write, and the transaction can commit between the two. The update is then missing, and `scope.transaction()` still reports success. If the call fails and nobody handles its rejection, Node.js ends the process by default.

**Make the calls one after another,** without `Promise.all`, `Promise.allSettled`, `Promise.any` or `Promise.race`. Parallel calls wait for the same connection, so they save no time. With MikroORM on SQL Server they can even [write outside the transaction](#parallel-calls-with-mikroorm-on-sql-server). Never run a call of the outer transaction beside a nested one: when the nested one fails, that call is rolled back with it, although it reported success. The same holds for two nested transactions side by side: when one fails, the other can lose rows, although it resolved.

```typescript
// Not this
await scope.transaction(() => Promise.all([orderRepo.insert(order), lineRepo.insert(line)]))

// This
await scope.transaction(async () => {
  await orderRepo.insert(order)
  await lineRepo.insert(line)
})
```

`listWithPagination()` sends its two reads in parallel. That is safe in a transaction, because they write nothing.

**While a stream is open, make no other call in that transaction.** The toolkit refuses it with the code `ERR_STREAM_OPEN`. Read the stream to its end or stop it first. A stream ends with the callback, so do not return one from it. See [Streams inside a transaction](streams.md#streams-inside-a-transaction).

**While `bulkInsert()` runs, make no other call in that transaction,** also not from the source that gives it the rows. The toolkit refuses it with the code `ERR_BULK_INSERT_OPEN`. See [Read and write at the same time](bulk-insert.md#read-and-write-at-the-same-time).

**Do not swallow these two codes.** A refused call has sent nothing, and it does not make the transaction rollback-only. If the code catches the error, for example with `Promise.allSettled`, the transaction commits without that call. Only when the call had already written a part, for example of a large `insertMany()`, does the transaction roll back.

**Do not call `commit()` or `rollback()`** on what `scope.getConnection()` returns, because the scope ends its transactions itself. To commit, return from the callback. To roll back, throw an error.

The [ESLint rule](upgrading-to-4.0.md#find-the-patterns-with-eslint) finds `try/catch`, `.catch()` and `Promise.all` inside transaction callbacks.

## Do side effects after the commit

Send HTTP requests, e-mails and queue messages after `scope.transaction()` has resolved. A rollback cannot take them back. The transaction can still fail at its end, and a retry would send them twice.

```typescript
const created = await scope.transaction(async () => {
  const created = await orderRepo.insert(order)
  await lineRepo.insert({ ...line, orderId: created.id })
  return created
})
await mailer.sendOrderConfirmation(created) // only after the commit
```

The toolkit has no hook that runs after a commit. `scope.isInTransaction()` tells whether the current code runs inside a transaction of this scope.

## Retry a deadlock

A deadlock, or a serialization failure at a strict isolation level, is not a fault of the data. The same work usually succeeds when it runs again. Repeat the **outermost** transaction, never a nested one, because on SQL Server the error has already ended the whole transaction.

The toolkit has no retry of its own. This function is enough:

```typescript
import { IConnectionScope, isDeadlock, TransactionOptions } from '@cleverjs/toolkit'

async function transactionWithRetry<T>(
  scope: IConnectionScope,
  work: () => Promise<T>,
  options?: TransactionOptions,
  attempts = 3
): Promise<T> {
  if (scope.isInTransaction()) {
    throw new Error('transactionWithRetry must start the outermost transaction')
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await scope.transaction(work, options)
    } catch (error) {
      if (attempt >= attempts || !isDeadlock(error)) {
        throw error
      }
    }
  }
}
```

- **Use [`isDeadlock()`](database-errors.md), not an `instanceof` check.** It recognises deadlocks and serialization failures of both databases, also inside a `TransactionRolledBackError`. A serialization failure at the commit does not arrive as an exception class of MikroORM.
- **Build the data inside `work`.** It runs again from the start. With MikroORM, a new related entity keeps the id that the failed attempt gave it, so do not reuse objects from an earlier attempt.

## Limit the wait for a row

When two transactions change the same row, the second one waits until the first one ends. An insert waits in the same way when somebody is deleting the row that it refers to. PostgreSQL sets no limit for this by default. So one transaction that hangs can stop many requests, and each of them holds a connection of the pool.

**On PostgreSQL, set `lock_timeout` for the connections of your service.** The value is in milliseconds:

```typescript
// Knex
knex({ client: 'pg', connection: { host, user, password, database, options: '-c lock_timeout=5000' } })

// MikroORM
MikroORM.init({ /* your configuration */ driverOptions: { lock_timeout: 5000 } })
```

Both set the same thing. The types of Knex do not know `lock_timeout`, so there it goes into the text of `options`.

A longer wait now fails, and [`isLockTimeout()`](database-errors.md) recognizes the error. Catch it outside the transaction:

```typescript
import { isLockTimeout } from '@cleverjs/toolkit'

try {
  await teamService.rename(teamId, name)
} catch (error) {
  if (isLockTimeout(error)) {
    throw new Error('Somebody else is changing this team. Try again.', { cause: error })
  }
  throw error
}
```

- **The limit counts for each wait, not for the whole transaction.** With a limit of 5 seconds, a transaction can wait 4 seconds for one row and 4 seconds for the next.
- **It holds for every query on these connections,** raw queries and the migrations of MikroORM included. A migration that waits too long for a table then fails, and nothing of it is applied. Without a limit it waits, and other requests for that table wait behind it.
- **PgBouncer refuses the setting** unless its own configuration allows it: see [`ignore_startup_parameters`](https://www.pgbouncer.org/config.html). Listed there, the setting is ignored and limits nothing. Behind PgBouncer, give the limit to the database user instead: `alter role my_service set lock_timeout = '5s'`.
- **[`scope.lock()`](named-locks.md) keeps its own `waitMs`,** also a longer one. After it, your limit holds again.
- **For one transaction that may wait longer,** change the limit with its first query: `set local lock_timeout = 0` means no limit. Send it through `scope.getConnection()`. The change ends with the transaction.

**On SQL Server, the request timeout of the driver is the limit.** It ends every query that takes too long, by default after 15 seconds with Knex and 60 seconds with MikroORM. The driver has no setting for locks alone. `set lock_timeout` does not help either: sent as a query of its own, it [lasts only for that query](#keep-xact_abort-off).

Why the toolkit has no option of its own for this is in [ADR 0008](adr/0008-lock-waits-are-limited-by-the-connection.md).

## SQL Server

The rest of this page matters only for services on SQL Server.

### Errors that end the whole transaction

A nested transaction cannot contain every error on SQL Server. These errors end the outer transaction too:

- a deadlock (1205)
- a conversion error (245)
- an error inside a T-SQL `TRY/CATCH` that leaves the transaction uncommittable (3998)
- a text that is too long for its column in a `BulkLoad` (4815): always with Knex, and above 4,000 characters with MikroORM

After a nested transaction has failed, the scope therefore asks the server whether the outer one is still open. If it is not, the outer one becomes rollback-only: its later calls send nothing, and it ends in `TransactionRolledBackError`. PostgreSQL contains these errors in the nested transaction. So code that passes its tests on PostgreSQL can still lose the whole transaction on SQL Server.

### Parallel calls with MikroORM on SQL Server

The toolkit does not prevent this case. Several calls of one transaction run in parallel, and one fails with an error that ends the transaction. A write that was waiting behind it is then sent outside any transaction, and it is saved. The caller gets an error and believes that nothing was saved. Awaiting the calls one after another avoids it.

### Connections with an open transaction in the pool

Code of the service can give a connection back to the pool while a transaction is still open on it. With Knex this happens in a plain `knex.transaction()` whose calls run in parallel, when one of them fails. Whatever is written on such a connection later reports success, but it is never committed.

With Knex, `scope.transaction()`, the streams and `BulkLoad` do not use such a connection. The pool replaces it, and Knex logs a warning: `Connection Error: given back to the pool with an open transaction`.

A single call outside a transaction is not protected. It can lose its row while other code uses `knex.transaction()` in this way. So await the calls of a plain `knex.transaction()` one after another, or open the transaction with the scope.

### Keep XACT_ABORT off

`XACT_ABORT` is a session setting of SQL Server. The driver, tedious, turns it off at login unless you set its option `abortTransactionOnError`. Leave it off. When it is on, every run-time error ends the whole transaction, so a nested transaction can no longer contain an error.

Set session options in the driver options (`driverOptions` with MikroORM), not with a `SET` query. A `SET` sent as a query of its own lasts only for that query: after `em.execute('set xact_abort on')`, the next query runs with the old setting.

### Unfinished calls with Knex

If you await every call, you can skip this section. It describes what happens to calls that still run or wait when a transaction ends.

`KnexConnectionScope` sends all calls of a transaction on its connection, one after another, raw queries included. Only `bulkInsert()` does not wait for its turn: it fails when another call is running. Knex alone does not guarantee this. It has one waiting list for all SQL Server connections of the process, so a waiting call could run on another connection, outside the transaction ([knex issue 6589](https://github.com/knex/knex/issues/6589)).

- **The callback returns.** The scope waits for the statements that already run or wait, and commits them.
  - If one of them belongs to a repository call and fails, the transaction rolls back.
  - A statement that a call wants to send later is refused with `This transaction has ended, so this call was not sent`. After an `updateOne()` or `updateById()`, the transaction then rolls back. After a large `insertMany()`, it can commit without some or all of the rows. After a raw query, it commits without that query.
  - A raw knex stream that is still open is cancelled. With `XACT_ABORT` on, that ends the transaction, and the commit fails.
- **The callback throws.** The running call is cancelled, and the waiting ones are not sent. Their promises reject.
- **A nested transaction fails.** A call of the outer transaction that is running at that moment is cancelled too.
- **The connection was closed, or SQL Server has ended the transaction.** A later call is not sent, and the transaction rolls back. The call rejects with a text that ends in `so this call was not sent`, or with `TransactionRolledBackError` after a failed repository call.
- **SQL Server does not answer a cancel for 15 seconds.** The scope closes the connection, and the pool opens a new one.

Open a nested transaction with `scope.transaction()`, not with `scope.getConnection().transaction()`. In a savepoint that knex opened itself, a call that waits behind a failed one is not rolled back with it, and the outer transaction saves it.

The scope replaces internal methods of knex for this. If a knex version does not have them, `scope.transaction()` fails with an error that says so.

## Related pages

- [ADR 0001](adr/0001-transactions-are-rollback-only.md): why a failed call makes the transaction rollback-only, with measurements on both databases
- [ADR 0004](adr/0004-early-stop-ends-the-query.md): why other calls are refused beside a stream or a bulk insert
- [ADR 0005](adr/0005-own-request-queue-for-knex-on-sql-server.md): why the scope sends the calls of Knex on SQL Server itself
- [Complex reads](complex-reads.md): queries of your own that run in the open transaction
