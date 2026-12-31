# Upgrading from 3.x to 4.0

Your service compiles against 4.0 without changes, but some of its code behaves differently. Work that 3.x committed is now rolled back, and a change that 3.x saved can stay unsaved. This page helps you find those places before your users do.

**Do you go from 3.x straight to 4.1 or later?** Then you need two lists: this page, and the entry for 4.1.0 in the [changelog](../CHANGELOG.md). Version 4.1 changes `bulkInsert()` and `stream()` in ways that this page does not repeat.

## What is different

- **A caught database error no longer lets a transaction commit.** This holds for MikroORM and Knex. When a repository call fails with a database error inside `scope.transaction()`, the transaction can only roll back. This is called [rollback-only](transactions.md#rollback-only). In 3.x, the result depended on the database. SQL Server could commit the other writes. PostgreSQL could report success although it had saved nothing.
- **Each call of a `MikroRepository` works in its own `EntityManager`.** The repository makes a copy with `em.fork()` for every call. In 3.x, all calls of a request shared one `EntityManager`. A write that had failed could be sent again by the next write, and a change could be saved by a call that had nothing to do with it. Knex services are not affected.

The API is the same, with one new export: `TransactionRolledBackError`.

Go through the page in this order:

1. [Raise the MikroORM packages](#raise-the-mikroorm-packages), if you use them.
2. [Find the patterns with ESLint](#find-the-patterns-with-eslint).
3. Check by hand what ESLint cannot see: [every service](#check-every-service), then [a service with MikroORM](#check-a-service-with-mikroorm).
4. [Notice what you missed](#notice-what-you-missed), in tests and in the logs.

## Raise the MikroORM packages

Skip this step if the service uses only Knex.

Raise **all** `@mikro-orm/*` packages to the same version, 7.2.13 or later, and for toolkit 4.3 or later 7.2.17. That includes the driver package, `@mikro-orm/postgresql` or `@mikro-orm/mssql`, and `@mikro-orm/decorators` or `@mikro-orm/migrations` if you have them. Then check which Kysely the driver package brings:

```bash
pnpm why kysely
```

It must show 0.29.9 or later under `@mikro-orm/sql`.

The peer warning of the toolkit names only `@mikro-orm/core`. If you raise only that package, the warning goes away, but the driver package keeps its old Kysely. Then two defects stay:

- On SQL Server, each transaction that the server ends, for example after a deadlock, takes one connection out of the pool for ever.
- On PostgreSQL, a transaction that saved nothing can still report success.

With toolkit 4.1 there is a third reason on SQL Server. An old driver package brings `tedious` 20.0.0, and the first `stream()` of a `MikroRepository` then ends the process. For the same reason, do not force an older `tedious` with an override.

## Find the patterns with ESLint

This rule finds the patterns that break most often: a caught error and parallel calls inside a transaction. It warns on `try/catch`, `.catch()`, and `Promise.all`, `allSettled`, `any` and `race` in a function that is passed to a method named `transaction`.

Merge it into the `eslint.config.mjs` of your service:

1. Add the import, unless the file already has it.
2. Add the two constants and the object `transactionRules`.
3. Put `transactionRules` at the end of the exported array.
4. If your configuration already sets `no-restricted-syntax` for `.ts` files, add the three entries to that list instead. A later setting of a rule replaces an earlier one.

```javascript
import tseslint from 'typescript-eslint'

const callback = "CallExpression[callee.property.name='transaction'] > :function"
const nested = "CallExpression[callee.property.name='transaction']"

const transactionRules = {
  files: ['**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  rules: {
    'no-restricted-syntax': [
      'warn',
      {
        selector: `${callback} TryStatement[handler]:not(:has(${nested}))`,
        message:
          'A repository error caught in scope.transaction() still rolls everything back (TransactionRolledBackError). Rethrow it, or put the step in a nested scope.transaction() and catch outside it.',
      },
      {
        selector: `${callback} CallExpression[callee.property.name='catch']`,
        message:
          'A repository error caught in scope.transaction() still rolls everything back (TransactionRolledBackError). Rethrow it, or put the step in a nested scope.transaction() and catch outside it.',
      },
      {
        selector: `${callback} CallExpression[callee.object.name='Promise'][callee.property.name=/^(all|allSettled|any|race)$/]`,
        message: 'A transaction has one connection, so parallel repository calls gain nothing and can be unsafe. Await them one by one.',
      },
    ],
  },
}

export default [
  // the entries your configuration already has
  transactionRules,
]
```

The rule reads only the text of the callback, so know its limits:

- **It does not look into functions that the callback calls.** Neither does it see a function passed by name, as in `scope.transaction(work)`. Check those by hand.
- **It accepts every `try/catch` that contains a nested `transaction(...)`,** because that is the way to go on after an error. If the same `try` block also calls a repository directly, the rule does not see that call.
- **It warns on `.catch()` after a nested transaction,** although that code is correct. Write it with `try/catch`.

## Check every service

These checks hold for MikroORM and Knex. The ones that a service meets most often come first.

### An error caught inside a transaction

- **Look for:** `try/catch` or `.catch()` around a repository call inside `scope.transaction()`, also in helpers that the callback calls.
- **What happens now:** the later calls of the transaction are not sent, and nothing is committed. `scope.transaction()` throws `TransactionRolledBackError`, with the first database error as its `cause`.
- **What to do:** let the error leave the callback. If the transaction must go on without the failed step, put that step in a nested transaction and catch the error outside it:

```typescript
// 3.x: the audit row may fail, the order is saved (on SQL Server)
await scope.transaction(async () => {
  await orderRepo.insert(order)
  try {
    await auditRepo.insert(entry)
  } catch (error) {
    logger.warn(error)
  }
})

// 4.0: the same, on both databases
await scope.transaction(async () => {
  await orderRepo.insert(order)
  try {
    await scope.transaction(() => auditRepo.insert(entry))
  } catch (error) {
    logger.warn(error)
  }
})
```

"Update the row, else insert it" keeps working without this. `Entity to update not found` is not an error of the database. The full list is in [Which errors make a transaction rollback-only](transactions.md#which-errors-make-a-transaction-rollback-only), and [Go on after an error](transactions.md#go-on-after-an-error) names the errors that a nested transaction cannot contain on SQL Server.

### Error handlers that look at the class or the code

- **Look for:** code around `scope.transaction()` that turns a database error into an answer, for example a unique violation into HTTP 409.
- **What happens now:** if the callback caught the database error, the handler gets a `TransactionRolledBackError`. The database error is in its `cause`. With MikroORM, the `cause` is the raw error of the driver when it came from `stream()` or `bulkInsert()`, and not a `DriverException`.
- **What to do:** look at `cause` too. From 4.1 on, `isUniqueViolation()` and its two sister functions do that for you, see [Database errors](database-errors.md).

### Parallel calls inside a transaction

- **Look for:** `Promise.all`, `allSettled`, `any` or `race` over repository calls in one transaction.
- **What happens now:** a transaction has one connection, so the calls never gained anything. With MikroORM on SQL Server they are also unsafe, as in 3.x. When one call ends the transaction, for example with a deadlock, a call that waits behind it is committed outside the transaction. 4.0 does not prevent this.
- **What to do:** await the calls one by one. See [Rules inside a transaction](transactions.md#rules-inside-a-transaction).

### Retries after a deadlock

- **Look for:** code that runs a transaction again after a deadlock or a serialization failure.
- **What happens now:** the error can arrive inside a `TransactionRolledBackError`, so a check of its class or code misses it.
- **What to do:** look at the error and at its `cause`, or use `isDeadlock()` from 4.1 on. Run the outermost transaction again, and not a nested one. Build the data again for each attempt. See [Retry a deadlock](transactions.md#retry-a-deadlock).

### A stream that is not read to its end

- **Look for:** `break` in a loop over `repository.stream()` inside a transaction, or a stream that nobody reads.
- **What happens now:** 4.0 reads the remaining rows and drops them before the next call and before the commit. A large result costs time there. An error in one of these rows rolls the transaction back. In 3.x nobody saw such an error.
- **What to do:** with 4.1 or later, nothing: the query ends at once. With 4.0, limit the query to the rows you need.

### Queries of your own

- **Look for:** queries through `scope.getConnection()`, and methods that you added to a subclass of a repository.
- **What happens now:** nothing new. The toolkit does not see these queries, so an error that you catch there does not make the transaction rollback-only. The transaction can then still save a part of the work, or report success after it saved nothing.
- **What to do:** do not catch their errors inside the transaction. See [What rollback-only does not cover](transactions.md#what-rollback-only-does-not-cover).

### A connection scope of your own

- **Look for:** a class of yours that implements `IConnectionScope` and opens its transactions itself.
- **What happens now:** its transactions do not become rollback-only. With MikroORM, each call still gets its own `EntityManager`, but lazy loading on what a call returned does not work after the transaction.
- **What to do:** hand `transaction()` on to a `MikroConnectionScope` or a `KnexConnectionScope`. While one of its transactions is open, return its connection from `getConnection()`.

## Check a service with MikroORM

All checks in this section hold **only for `MikroRepository`**. Most of them follow from one fact: [each call works in its own EntityManager](repositories.md#each-call-works-in-its-own-entitymanager).

### Unit tests with a mocked EntityManager

- **Look for:** tests that give a `MikroRepository` a mock, often through a stub scope.
- **What happens now:** they fail, for example with `fork is not a function`.
- **What to do:** add what each call uses now: `fork()`, `getTransactionContext()`, and on the fork `getUnitOfWork(false).getIdentityMap()`. Version 4.1 needs a few more, see the changelog.

### Changes made through the EntityManager

- **Look for:** an entity that is loaded with `scope.getConnection().findOne(...)`, made with `em.create(...)`, or taken from `findPartial()`, and then changed. In 3.x, the next write of any repository saved the change.
- **What happens now:** outside a transaction, no repository call saves it, and no error says so. Inside `scope.transaction()`, a change made through the `EntityManager` is still saved at the commit.
- **What to do:** save the change with a repository call. Inside a transaction, remove the old change when you do that, or it is saved twice.

### Changes to a related entity

- **Look for:** code that changes an entity that it reached through another one, for example `order.customer` or an item of a collection. Look also for a changed entity that is passed to a write as a relation.
- **What happens now:** no repository call saves the change. In 3.x, any later write of the request did.
- **What to do:** save it through the repository of that entity.

### Related entities compared as objects

- **Look for:** `===`, a `Set` or a `Map` over related entities from two different calls.
- **What happens now:** two calls return two objects for the same row, so the comparison is `false`.
- **What to do:** compare the primary keys.

### Mappers that read a related entity

- **Look for:** a mapper whose `toEntity` reads a field of a related entity, for example the name of the author.
- **What happens now:** the mapper gets a reference that holds only the primary key. Every other field is `undefined`, so a value computed from it is saved wrong, without an error.
- **What to do:** compute such a value before the write, in the service or in the hook `beforeInsert`.

### Bulk inserts in a transaction that MikroORM opened

- **Look for:** `bulkInsert()` with `COPY` or `BulkLoad` inside `orm.em.transactional()` or after `em.begin()`.
- **What happens now:** the rows belong to that transaction, and a rollback removes them. In 3.x they were written outside it and stayed.
- **What to do:** usually nothing. With `fallbackInTransaction: false` in the options of the strategy, such a call now throws. From 4.1 on, it throws only for a `BulkLoad` with a `factory` of your own.

### Subscribers

- **Look for:** event subscribers that use `args.em`.
- **What happens now:** `args.em` is the `EntityManager` of that one call, and not the one of the request. Reading through it and adding rows in `onFlush` still work.
- **What to do:** do not expect to find in it what other calls have loaded.

### Domain classes with `#private` fields

- **Look for:** an instance of such a class that is passed to a write together with a relation, also when the relation is only `ref(UserEntity, 1)`.
- **What happens now:** the write fails with `TypeError: Cannot read private member ...`.
- **What to do:** use the `private` keyword of TypeScript for these fields, or pass a plain object.

## What stays the same

You may meet these while you check, and they are not new. All three concern MikroORM:

- **A new related entity cannot be used again after a failed write.** It keeps an id and counts as saved, so a second attempt with the same object fails on the foreign key. Create the object again, or save it first in a call of its own.
- **A failed `bulkInsert()` whose rows hold a related entity adds these rows to the loaded collection of that entity.** They are only in memory. A later write does not save them.
- **`update()` by condition writes a wrong link for a polymorphic relation.** The id of the entity goes into the column for its type. Use `updateOne()` or `updateById()`, which write the right link.

One thing got easier. Repository calls on `orm.em` now work outside a request, for example in a job.

## Notice what you missed

Run the tests that use a real database. Tests with mocked repositories do not show these changes.

After the release, look for `TransactionRolledBackError` in the logs. The message `A database call failed inside this transaction and the error was caught` means that a `try/catch` or `.catch()` is still inside that transaction. With the message `A database call failed earlier in this transaction, so this call was not sent`, the code also went on after it. The `cause` of the error is the database error that was caught.

A change that is no longer saved gives no error, so no log shows it. For these, the checks for MikroORM above are the only way.

Why transactions work this way, and what else was considered, is in [ADR 0001](adr/0001-transactions-are-rollback-only.md).
