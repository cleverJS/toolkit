# Database errors

A service often has to turn "this name already exists" into a clear answer to the user, or repeat its work after a deadlock. The error itself is hard to recognize: PostgreSQL and SQL Server report it in different fields, and MikroORM, Knex and Kysely wrap it differently. Four functions of the toolkit hide the difference.

```typescript
import { isUniqueViolation } from '@cleverjs/toolkit'

async function createTeam(name: string): Promise<Team> {
  try {
    return await teams.insert({ name })
  } catch (error) {
    if (isUniqueViolation(error, 'teams_name_unique')) {
      throw new NameTakenError(`The name "${name}" is taken`)
    }
    throw error
  }
}
```

`NameTakenError` is an error class of the service. **Always rethrow what you do not recognize,** as the last line does. Otherwise another failure, such as a lost connection, looks like success.

## The four functions

Each function takes any value and returns `true` or `false`. It never throws.

| Function | True for | PostgreSQL `code` | SQL Server `number` |
|---|---|---|---|
| `isUniqueViolation(error, constraint?)` | a value that must be unique is already there, primary keys included | `23505` | `2601`, `2627` |
| `isForeignKeyViolation(error, constraint?)` | a row refers to a row that does not exist, or a deleted row is still in use | `23503`, `23001` | `547`, but not for a `CHECK` constraint |
| `isDeadlock(error)` | the database ended the transaction so that another one could go on | `40P01`, `40001` | `1205` |
| `isLockTimeout(error)` | another transaction holds a lock, and the wait for it took too long or was not allowed | `55P03` | `1222` |

- **`isDeadlock()` also covers a serialization failure,** the code `40001`. PostgreSQL reports it when two transactions with a strict isolation level collide. The remedy is the same: [run the whole transaction again](transactions.md#retry-a-deadlock).
- **A refused [named lock](named-locks.md)** counts too. When its `LockNotGrantedError` has the `reason` `'deadlock'`, `isDeadlock()` is true. When it has `'timeout'`, `isLockTimeout()` is true.
- **`isLockTimeout()` needs a limit for the wait.** Without one, PostgreSQL waits for ever and reports nothing: see [Limit the wait for a row](transactions.md#limit-the-wait-for-a-row). It does not recognize the request timeout of the SQL Server driver, because that error does not say what the query waited for.
- **Other errors give `false` in all four,** for example a refused `CHECK` constraint.
- **Only `Error` objects are recognized.** This matters in a test that imitates the database. Reject with `Object.assign(new Error('duplicate'), { code: '23505' })`. A plain object `{ code: '23505' }` gives `false`.

> [!IMPORTANT]
> The functions know only PostgreSQL and SQL Server. On MySQL, SQLite and any other database they always return `false`, also for a real duplicate.

## Name the constraint

A table can have several unique constraints and foreign keys. Without the second argument, a function is true for any of them. Then a duplicate email address could be reported as a name that is taken. Pass the name of the constraint or unique index, exactly as in the database and without the schema.

On SQL Server, the name stands only in the text of the error message. This was checked with English messages. With some server languages the name is not found, and the function returns `false`. Leave the name out if your server uses another language.

## Errors from a transaction

Catch the error outside `scope.transaction()`, where the whole transaction has already been rolled back:

```typescript
async function createTeamWithOwner(name: string, userId: number): Promise<Team> {
  try {
    return await scope.transaction(async () => {
      const team = await teams.insert({ name })
      await members.insert({ teamId: team.id, userId })
      return team
    })
  } catch (error) {
    if (isUniqueViolation(error, 'teams_name_unique')) {
      throw new NameTakenError(`The name "${name}" is taken`)
    }
    throw error
  }
}
```

When a repository call fails and you catch its error inside, the transaction is still [rollback-only](transactions.md#rollback-only). To continue with the same transaction, see [Go on after an error](transactions.md#go-on-after-an-error).

## Errors inside other errors

Sometimes the database error is wrapped in another one. The functions look inside these:

- `TransactionRolledBackError`, which `scope.transaction()` throws when the code inside caught a database error;
- `LockNotGrantedError`;
- an `AggregateError` and an array of errors.

They do not look into the `cause` of any other error. When your service throws `new NameTakenError('...', { cause: error })`, it has already answered the database error. So the functions return `false` for it, and code further up does not treat it as a database error again.
