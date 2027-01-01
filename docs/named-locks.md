# Take a named lock

Some writes depend on what was read just before, for example "do not remove the last owner of a team". Two such requests at the same moment can both count two owners, and both remove one. A transaction alone does not prevent that, and often no unique index can.

`scope.lock()` makes the second request wait until the transaction of the first one has ended. Then it reads the new state and decides correctly.

```typescript
await scope.transaction(async () => {
  await scope.lock(`team_owners:${teamId}`, { waitMs: 5000 })
  // read, decide, write
})
```

You need:

- PostgreSQL or SQL Server. On any other database, `lock()` throws an error.
- `KnexConnectionScope` or `MikroConnectionScope`. Both have `lock()`, and both take the same lock for the same name.
- An open transaction of that scope. Outside `scope.transaction()`, `lock()` throws, also inside a bare `knex.transaction()` or `em.transactional()`.

## Lock, read, decide, write

`lock()` is not part of `IConnectionScope`. Type the scope as `IConnectionScope & ITransactionLock` in a class that uses it:

```typescript
import { ConditionBuilder } from '@cleverjs/condition-builder'

import { IConnectionScope, IRepository, ITransactionLock } from '@cleverjs/toolkit'

class TeamService {
  constructor(
    private readonly scope: IConnectionScope & ITransactionLock,
    private readonly ownerRepo: IRepository<TeamOwner, 'id'>
  ) {}

  async removeOwner(teamId: number, ownerId: number): Promise<void> {
    const ownersOfTeam = ConditionBuilder.create({ teamId }).build()

    await this.scope.transaction(async () => {
      await this.scope.lock(`team_owners:${teamId}`, { waitMs: 5000 })
      const owners = await this.ownerRepo.count(ownersOfTeam) // read after the lock
      if (owners < 2) {
        throw new Error('A team needs at least one owner')
      }
      await this.ownerRepo.deleteById(ownerId)
    })
  }
}
```

Two rules make the lock work:

- **Take the lock before the first read of what it protects.** What you read earlier can be out of date when the lock is granted.
- **Every writer must take the same lock.** It protects no table and no row. Code that does not ask for the lock is not stopped. In the example, every other place that removes an owner needs it too.

There is no `unlock()`. The database releases the lock when the outermost transaction commits or rolls back. If a nested transaction took the lock and rolls back, the lock is released at that moment. If the nested one succeeds, the lock stays until the outermost one ends.

## Choose the name and the options

**The name** is 1 to 255 characters long, and it is shared by the whole database. Start it with what it protects, such as `team_owners:42`, so that two parts of the system do not block each other by accident. Names are compared exactly, including case and spaces. Only spaces at the end do not count on SQL Server.

Prefer an id to an e-mail address in the name. The name is not in the SQL text, but it can reach a log: when the service logs the whole `LockNotGrantedError`, or when PostgreSQL logs statements with their parameters.

**`waitMs`** says how long to wait for a busy lock, in milliseconds. It is required, because only the service knows how long its caller can wait. `0` means do not wait. A waiting request keeps its transaction and its connection of the pool.

`waitMs` limits only the wait for this lock. When you have the lock, a write can still wait for a row that another transaction has changed. On PostgreSQL that wait has no end by default: see [Limit the wait for a row](transactions.md#limit-the-wait-for-a-row).

Keep `waitMs` shorter than the time limit of a query. Otherwise the wait ends with an error of the driver or the database, and not with `LockNotGrantedError`:

- **SQL Server:** the request timeout of the driver, by default 15 seconds with Knex and 60 seconds with MikroORM.
- **PostgreSQL:** `statement_timeout`, if the service sets it. The error code is `57014`.

**`mode`** is `'exclusive'` by default: one transaction holds the lock, and all others wait. Any number of transactions can hold a `'shared'` lock at the same time, but an exclusive request waits for all of them. Use `'shared'` for readers that only need the writer to stay out.

## Handle a lock that is not granted

`lock()` then throws `LockNotGrantedError`. The field `lockName` has the name, and `reason` says why:

- **`'timeout'`:** another transaction still held the lock after `waitMs`. [`isLockTimeout()`](database-errors.md) recognises it, and also a wait for a row that took too long. So one check can give both the same answer.
- **`'deadlock'`:** waiting would have been a deadlock. Only SQL Server gives this reason. PostgreSQL raises its usual deadlock error, `40P01`. `isDeadlock()` recognises both, so you can [run the transaction again](transactions.md#retry-a-deadlock).

Other database errors arrive unchanged.

Catch the error outside the transaction, for example to tell the user to try again:

```typescript
import { LockNotGrantedError } from '@cleverjs/toolkit'

try {
  await teamService.removeOwner(teamId, ownerId)
} catch (error) {
  if (error instanceof LockNotGrantedError) {
    throw new Error('Somebody else is changing the owners of this team. Try again.', { cause: error })
  }
  throw error
}
```

Catching it inside the transaction does not help. An error of `lock()`, also one about a wrong argument, makes the transaction [rollback-only](transactions.md#rollback-only), so it can no longer commit.

One case is different. While a stream or a `bulkInsert()` of the same transaction is open, `lock()` is refused with the code `ERR_STREAM_OPEN` or `ERR_BULK_INSERT_OPEN`. If you catch that error, the transaction can commit **without the lock**. So let every error of `lock()` leave the callback.

### Go on when the lock is busy

Sometimes a busy lock is a normal answer, for example when another instance of the service already runs the same import. Take the lock in a nested transaction then, and catch the error outside that one. The outer transaction stays usable, and a granted lock stays held after the nested transaction has ended:

```typescript
await scope.transaction(async () => {
  try {
    await scope.transaction(() => scope.lock('price_import', { waitMs: 0 }))
  } catch (error) {
    if (error instanceof LockNotGrantedError) return // another instance is importing
    throw error
  }
  await importPrices()
})
```

The same pattern lets you try again inside one transaction.

## Avoid deadlocks between locks

- **Take several locks in one fixed order,** for example sorted by name. Two transactions that take the same two locks in opposite orders wait for each other.
- **Take them one after another,** not with `Promise.all`. This is the general [rule for calls inside a transaction](transactions.md#rules-inside-a-transaction).
- **Do not take a lock as `'shared'` and then as `'exclusive'`** in the same transaction. Two transactions that do this wait for each other.

Taking the same lock twice in one transaction is fine.

## Use `read committed` on PostgreSQL

`read committed` is the default level. At `repeatable read` and `serializable`, a read after the wait does not see what the previous holder has saved. The lock would protect nothing, so `lock()` throws at these levels. On SQL Server such a read does see it, and all levels are allowed.

## Replace a hand-written lock

The toolkit uses `pg_advisory_xact_lock` on PostgreSQL and `sp_getapplock` on SQL Server. If a service already calls one of them itself, check that the old and the new version take the same lock. Both versions run for a while during a deployment.

- **PostgreSQL:** the key is `hashtextextended(name, 0)`. A version that uses `hashtext` or a number of its own takes another lock, so nothing protects the data while both run. Deploy at a quiet moment, or take both locks for one release.
- **SQL Server:** the lock is the same if the name is the same and both take it in the same database.

## Offer the lock in a scope of your own

A custom class that implements `IConnectionScope` still compiles without `lock()`. If it should have one, pass the call on to the `MikroConnectionScope` or `KnexConnectionScope` that opened the transaction.

With MikroORM, the statements of `lock()` do not appear in its query log (`debug`).
