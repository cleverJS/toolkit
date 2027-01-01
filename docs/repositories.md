# Repositories

A service that calls Knex or MikroORM directly is full of column names, and its business code depends on that library. With a repository, the service depends on one interface, `IRepository`, and works with its own objects and field names. The toolkit implements this interface twice: `KnexRepository` and `MikroRepository`.

This page shows how to create a repository and use it in a service. After that come the methods, conditions, lists with pages, mappers and hooks. Install the packages first, as described in [installation](installation.md).

- [Terms](#terms)
- [Define the domain type](#define-the-domain-type)
- [Choose a mapper](#choose-a-mapper)
- [Create the repository](#create-the-repository)
- [Use the repository in a service](#use-the-repository-in-a-service)
- [Methods](#methods)
- [Conditions, sort and select](#conditions-sort-and-select)
- [One page of a list](#one-page-of-a-list)
- [Repository hooks](#repository-hooks)
- [Write your own mapper](#write-your-own-mapper)
- [Each call works in its own EntityManager](#each-call-works-in-its-own-entitymanager) (MikroORM)
- [Rare cases](#rare-cases)

## Terms

- **Domain type:** the type your service works with, such as `User`. Its field names are the **domain names**, such as `isActive`.
- **Database type:** what the library reads and writes. With Knex it is the row, and its fields are **column names**, such as `is_active`. With MikroORM it is the entity class, and its fields are **property names**. MikroORM itself knows which column belongs to a property.
- **Mapper:** an object that converts between the two types, and translates domain names in queries.
- **Scope:** an object that gives the repository its connection. Repositories with the same scope share its [transactions](transactions.md).
- **Condition:** the `WHERE` part of a query, built with [`@cleverjs/condition-builder`](https://github.com/cleverJS/condition-builder). The same condition works with Knex and with MikroORM.

## Define the domain type

The examples on this page use this type. The database makes the `id`, and the columns are `id`, `email`, `name`, `is_active` and `created_at`.

```typescript
export interface User {
  id: number
  email: string
  name: string
  isActive: boolean
  createdAt: Date
}
```

## Choose a mapper

Every repository needs a mapper. Four of them are built in:

| Mapper | Library | Use it when |
|---|---|---|
| `IdentityMapper<Domain>` | Knex | fields and columns have the same names |
| `FieldMapper<Domain, Row>` | Knex | some columns have other names |
| `MikroIdentityMapper<Domain, Entity>` | MikroORM | fields and entity properties have the same names |
| `MikroFieldMapper<Domain, Entity>` | MikroORM | some entity properties have other names |

```typescript
import { FieldMapper, IdentityMapper, MikroFieldMapper } from '@cleverjs/toolkit'

new IdentityMapper<Country>()

// domain name: column name
new FieldMapper<User, UserRow>({ isActive: 'is_active', createdAt: 'created_at' })

// domain name: property name of the entity, not the column name
new MikroFieldMapper<Account, AccountEntity>(AccountEntity, { isActive: 'active' })
```

- **List only the names that differ.** The other fields pass through as they are.
- **With MikroORM, a different column name alone needs no `MikroFieldMapper`.** A property `isActive` with the column `is_active` works with `MikroIdentityMapper`.
- **The `Mikro*` mappers make instances of the entity class,** because MikroORM works with instances. So a default value in the class, such as `isActive = true`, is saved when the data leaves that field out.
- **`IdentityMapper` takes an optional list of fields,** such as `new IdentityMapper<Country>(['code', 'name'])`. Fields that are not in the list are dropped without an error, on reads and on writes.

If a value must be converted too, [write your own mapper](#write-your-own-mapper).

## Create the repository

Beside the mapper, a repository needs a scope and a condition registry. The registry holds the adapters that turn a condition into a query of the library. **A new registry is empty, so register the adapter yourself.** Without it, the first call with a condition fails with `Serializer 'knex' not registered`.

**Each adapter needs the name of the database,** `'postgres'` or `'mssql'`, because the two write some conditions in different ways. `KnexConditionAdapter` throws when the name does not fit the Knex client. The adapters for MikroORM and Kysely cannot notice a wrong name.

### With Knex

```typescript
import { AdapterType, ConditionAdapterRegistry, KnexConditionAdapter } from '@cleverjs/condition-builder'
import { FieldMapper } from '@cleverjs/toolkit'
import { KnexConnectionScope, KnexRepository } from '@cleverjs/toolkit/knex'
import knex from 'knex'

import { User } from './user'

interface UserRow {
  id: number
  email: string
  name: string
  is_active: boolean
  created_at: Date
}

const db = knex({ client: 'pg', connection: process.env.DATABASE_URL })
const scope = new KnexConnectionScope(db)

const conditionRegistry = new ConditionAdapterRegistry()
conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect: 'postgres' }))

const mapper = new FieldMapper<User, UserRow>({ isActive: 'is_active', createdAt: 'created_at' })

const users = new KnexRepository<UserRow, User, 'id'>(scope, mapper, {
  table: 'users',
  primary: ['id'],
  conditionRegistry,
})
```

`primary` lists the column names of the primary key. It is optional, but `updateOne()`, `findById()`, `updateById()` and `deleteById()` fail without it.

### With MikroORM

```typescript
import {
  AdapterType,
  ConditionAdapterRegistry,
  KyselyConditionAdapter,
  MikroOrmConditionAdapter,
} from '@cleverjs/condition-builder'
import { MikroIdentityMapper } from '@cleverjs/toolkit'
import { MikroConnectionScope, MikroRepository } from '@cleverjs/toolkit/mikro'
import { BaseEntity, defineEntity } from '@mikro-orm/core'
import { MikroORM } from '@mikro-orm/postgresql'

import { User } from './user'

class UserEntity extends BaseEntity {
  id!: number
  email!: string
  name!: string
  isActive!: boolean
  createdAt!: Date
}

const UserSchema = defineEntity({
  class: UserEntity,
  tableName: 'users',
  properties: (p) => ({
    id: p.integer().primary().autoincrement(),
    email: p.string(),
    name: p.string(),
    isActive: p.boolean().fieldName('is_active'),
    createdAt: p.datetime().fieldName('created_at'),
  }),
})

const orm = await MikroORM.init({ entities: [UserSchema], clientUrl: process.env.DATABASE_URL })
const scope = new MikroConnectionScope(orm.em)

const conditionRegistry = new ConditionAdapterRegistry()
conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter({ dialect: 'postgres' }))
conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: 'postgres' })) // for stream()

const mapper = new MikroIdentityMapper<User, UserEntity>(UserEntity)

const users = new MikroRepository<UserEntity, User, 'id'>(scope, mapper, {
  entityClass: UserEntity,
  conditionRegistry,
})
```

- **`MikroORM.init()` gets the schema; the repository and the mapper get the class.** `defineEntity()` connects the two.
- **`stream()` sends its query through Kysely,** the query builder inside MikroORM 7. That is why its conditions need a second adapter.
- **The primary key comes from the entity,** so you do not configure it here.

### The type parameters

Both classes take the database type, the domain type and, last, the fields that `insert()` does not ask for. In the examples that is `'id'`, because the database makes it. Name several as `'id' | 'createdAt'`. Without the third parameter, `insert()` asks for every required field of the domain type.

The config of both repositories also takes [`hooks`](#repository-hooks) and a [`bulkInsertStrategy`](bulk-insert.md).

## Use the repository in a service

The service takes the interface and calls the same methods for Knex and MikroORM:

```typescript
import { ConditionBuilder } from '@cleverjs/condition-builder'
import { IRepository } from '@cleverjs/toolkit'

import { User } from './user'

export class UserService {
  public constructor(private readonly users: IRepository<User, 'id'>) {}

  public async register(email: string, name: string): Promise<User> {
    return this.users.insert({ email, name, isActive: true, createdAt: new Date() })
  }

  public async activeUsers(): Promise<User[]> {
    const condition = ConditionBuilder.create({ isActive: true }).build()
    return this.users.findAll({ condition, sort: { name: 'asc' } })
  }

  public async rename(id: number, name: string): Promise<User> {
    return this.users.updateById(id, { name })
  }
}
```

Three things still depend on the library:

- **The results of [`findPartial()`](#what-findpartial-returns) and [`insertMany()`](#what-insertmany-returns).**
- **The values that `KnexRepository` returns.** They are those of the driver. On PostgreSQL a `numeric` is a text, and on SQL Server JSON is a text. `MikroRepository` converts them to the types of the entity. With Knex, convert them in [your own mapper](#write-your-own-mapper).
- **The values in a [`stream()`](streams.md).** They are those of the driver with both libraries. With MikroORM on PostgreSQL a time is a text there, not a `Date`.

[Complex reads](complex-reads.md) has a table of what each type becomes.

## Methods

An error of the database reaches the caller unchanged. The functions in [database errors](database-errors.md) recognize the common ones. Inside a transaction, such an error also makes the transaction [rollback-only](transactions.md#rollback-only).

### Read

| Method | Returns |
|---|---|
| `findOne(condition)` | the domain object, or `null`. If several rows match, the first one by the first column of the primary key. Without `primary` in the Knex config, any of them |
| `findById(id)` | the domain object, or `null` |
| `findAll({ condition, sort, paginator }?)` | an array of domain objects. Without arguments, all rows |
| `findPartial({ select, condition, sort, paginator })` | an array of objects with the selected fields, see [below](#what-findpartial-returns) |
| `count(condition?)` | the number of rows |
| `stream({ select, condition, sort, paginator }, { idleMs }?)` | a `Readable` that gives domain objects one by one, see [streams](streams.md) |

**A repository does not cache, and that is on purpose.** Each of these calls asks the database. A cache belongs in the service: only the service knows how old an answer may be, and which change makes it wrong. So keep the result there, around the call of the repository.

**Do not set `resultCache.global` in the configuration of MikroORM.** `MikroRepository` never takes the rows of its own table from that cache. But MikroORM loads some related rows in a query of their own, at once or later, and those still come from it. They can be old, and an update of such a row can be lost without an error. The toolkit cannot switch this off.

### Write

| Method | Returns |
|---|---|
| `insert(data)` | the saved domain object, with its generated key |
| `insertMany(items, { batchSize }?)` | an array that depends on the library, see [below](#insert-many-rows). `[]` for no items |
| `bulkInsert(stream)` | the number of rows, see [bulk insert](bulk-insert.md) |
| `updateOne(condition, data)` | the updated domain object. Throws unless exactly one row matches |
| `updateById(id, data)` | the same as `updateOne()` |
| `update(condition, data)` | the number of updated rows, `0` if none matches |
| `delete(condition)` | the number of deleted rows, `0` if none matches |
| `deleteById(id)` | `0` or `1` |

The number of rows and values that one insert takes is limited, and SQL Server tables with triggers need attention. See [How many rows one INSERT takes](bulk-insert.md#how-many-rows-one-insert-takes).

### Insert many rows

`insertMany()` sends up to 1,000 rows in one `INSERT`. With `batchSize` you choose another number:

```typescript
await products.insertMany(items)
await products.insertMany(items, { batchSize: 200 })
```

- **All rows are saved, or none.** When the rows need more than one `INSERT`, all of them run in one transaction. That is the open transaction of the scope, or one that `insertMany()` opens for itself.
- **Await the call,** or the rule above does not hold. If the callback of `scope.transaction()` returns while the call still has statements to send, the transaction can commit with only a part of the rows. `scope.transaction()` then reports no error, only the call itself does. See [Unfinished calls](transactions.md#unfinished-calls-with-knex).
- **The toolkit lowers `batchSize` to what the database takes** in one statement. See [How many rows one INSERT takes](bulk-insert.md#how-many-rows-one-insert-takes).
- **MikroORM can cut further.** Its own `batchSize`, in the configuration of MikroORM, is 300 by default. So 1,000 rows go in four statements, in the same transaction. Raise it there if you want larger statements. This does not hold for a mapper of your own that returns plain objects in place of entities: MikroORM does not cut those.
- **A `batchSize` that is not a positive integer throws,** and nothing is sent.
- **From about 10,000 rows, use [`bulkInsert()`](bulk-insert.md#when-to-use-it),** unless you need the new ids. It is faster, and it does not keep all rows in memory.

### Update one row

`updateOne()` and `updateById()` first read the row, and then write it by its primary key. They throw in these cases, and nothing is changed:

| Message | `code` | Cause |
|---|---|---|
| `Entity to update not found` | `ERR_UPDATE_NOT_FOUND` | no row matches |
| `Entity to update was deleted concurrently` | `ERR_UPDATE_NOT_FOUND` | `KnexRepository`: somebody deleted the row between the read and the write |
| `Multiple entities found for update` | none | more than one row matches |
| `Primary key is required for updateOne` | none | the `KnexRepository` has no `primary` |

The first two mean the same for the caller: the row is not there. So they have the same code, and a service can turn it into its own "not found":

```typescript
async function renameTeam(id: number, name: string): Promise<Team> {
  try {
    return await teams.updateById(id, { name })
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ERR_UPDATE_NOT_FOUND') {
      throw new TeamNotFoundError(id) // an error class of the service
    }
    throw error
  }
}
```

A transaction with the default isolation level does not prevent the delete in between, because the read does not lock the row.

> [!WARNING]
> `MikroRepository` does not notice such a delete. `updateOne()` then returns the object as if it were saved. It also writes only the fields that differ from the row it has read. So a value that another request wrote in between can stay in the table, although the result shows yours.

For these reasons, the condition of `updateOne()` may also no longer be true when the row is written. **When the update must depend on the current value, use `update()` and look at the number.** It is one statement, so the database checks and writes together:

```typescript
const condition = ConditionBuilder.create({ id, isActive: true }).build()
const changed = await users.update(condition, { isActive: false })
if (changed === 0) {
  // the user is not there, or somebody else was faster
}
```

**With read replicas in the configuration of MikroORM,** `updateOne()` and `updateById()` read the row from the primary database, where they also write it. A replica can be behind and not have the row yet. `findOne()`, `findById()`, `findAll()`, `findPartial()` and `count()` read from a replica when no transaction is open. So `findById()` right after an `insert()` can return `null`. When you need the new row, make both calls in one `scope.transaction()`: there, everything goes to the primary database.

### Which fields an update writes

These rules hold for `updateOne()`, `updateById()` and `update()`:

- **`undefined` leaves the column as it is, and `null` writes `NULL`.**
- **Data without any field to write** makes `KnexRepository` throw `Empty .update() call detected!`. `MikroRepository` changes nothing: `update()` returns `0`, and the other two return the row as it is.
- **`onUpdate` of a MikroORM entity runs in `updateOne()` and `updateById()`, but not in `update()`.** In the first two it also replaces a value that you give for the field. To set a field such as `modifiedAt` the same way in all three, use the [`beforeUpdate` hook](#repository-hooks) in place of `onUpdate`.

### Primary keys

For a key with one column, pass the value. For a composite key, pass an object with one value for each part:

```typescript
const user = await users.findById(42)
const deleted = await users.deleteById(42) // 0 or 1

await orderItems.findById({ order_id: 1, product_id: 2 }) // KnexRepository: column names
await orderItems.findById({ orderId: 1, productId: 2 }) // MikroRepository: property names
```

The names in the object are those in `repository.primary`, **not the domain names**: `primary` of the config with Knex, the key properties of the entity with MikroORM.

`findById()`, `updateById()` and `deleteById()` throw when:

- the repository has no primary key;
- a value is `null`, `undefined`, or anything else than a string, a number or a `Date`;
- the object has a part too few or too many, or a composite key gets a single value.

So a wrong id from a request can never become a condition that matches other rows. In your own implementation of `IRepository`, `buildPrimaryKeyCondition(primary, id)` from `@cleverjs/toolkit` does the same checks and returns the condition.

### What `findPartial()` returns

`findPartial()` takes domain names in `select`, but **its result does not go through the mapper**:

- **`KnexRepository`** returns the rows, with column names: `is_active`, not `isActive`.
- **`MikroRepository`** returns entity objects, with property names. They also have the primary key, even when it is not selected.

```typescript
const rows = await users.findPartial<{ id: number; name: string }>({ select: ['id', 'name'], sort: { name: 'asc' } })
```

The type in `<...>` is not checked against the database, so give it the names that the library returns. Without `select`, all fields come back. To get domain names, use `findAll()`, or [`stream()`](streams.md) with `select`. Both use the mapper, but a stream gives the values as the driver sends them. A stream of `MikroRepository` also does not apply the filters of MikroORM, so it can return rows that `findPartial()` hides. See the warning in [Stream one table](streams.md#stream-one-table).

### What `insertMany()` returns

- **`KnexRepository`** returns the saved rows, with column names. **On SQL Server they can stand in another order than the items.** Each row has its own id, so find the row of an item by a field, and not by its position. On MySQL, the array has one generated id for each `INSERT` that was sent, and not one for each row.
- **`MikroRepository`** returns the primary keys, one for each item, in the order of the items. They are plain values, as `insert()` gives them in the domain object. There are two differences: a `bigint` key is a text, and a composite key is an object with property names. You can pass both to `findById()`. This holds for a mapper that returns entities, as both mappers of the toolkit do. With plain objects, a composite key is an array, and `findById()` refuses it.

Name the type yourself: `insertMany<UserRow[]>(items)` with Knex, `insertMany<number[]>(items)` with MikroORM. It is not checked either.

### Ids of `insertMany()` with MikroORM on SQL Server

`ids[5]` is the id of `items[5]`, so you can save the children of an item with it. **This holds for `MikroRepository.insertMany()` from version 4.1.** MikroORM alone, and the toolkit before 4.1, can give an id to the wrong row on SQL Server, see [below](#flush-and-eminsertmany-of-mikroorm-on-sql-server).

The toolkit adds a number to each row and gets the number back beside the new id. An `INSERT` cannot return such a number, but a `MERGE` can. So you see `merge into` in the log of the database, and this statement only inserts. [ADR 0007](adr/0007-row-numbers-for-insert-many-on-sql-server.md) explains why we do it this way.

- **It takes a little more time:** 300 rows took about 50 ms, and 35 ms without the numbers.
- **In a few cases the rows go one by one,** each in an `INSERT` of its own, in the same transaction. The ids are right, but 300 rows take 1 to 2.5 s. This happens when the toolkit cannot add the number: a value is a sub-select, such as `raw('select …')`, a custom type puts SQL around its value, or SQL Server refuses the `MERGE`. It refuses it for a value such as `raw('next value for …')`, and for a table with a rule (`CREATE RULE`) on a column. Other fragments, such as `raw('getdate()')`, went in one statement in our tests.
- **An id that you give yourself needs no number.** When every item has its key, for example from `randomUUID()`, the insert goes as fast as before.
- **Do not use the ids as the order of the items.** SQL Server does not promise that they rise in this order, and in a table that is stored by another column than its id they do not. In ordinary tables they did in our tests, with one exception: some items lack a field whose column has a default in the database. Those items go in a statement of their own, so that they get the default, and their ids come before or after all the others. In a view, a synonym or a table of another database, every missing field does this. If you need the order, give every item the same fields, or sort by a column of your own. Mind that `null` stores `NULL` there, and not the default.
- **A view with an `INSTEAD OF INSERT` trigger gives no ids.** The database returns `0` for each row. Insert into the table behind the view if you need them.

### `flush()` and `em.insertMany()` of MikroORM on SQL Server

> [!WARNING]
> The toolkit cannot cure these two. When you save entities on SQL Server through the `EntityManager` of MikroORM, new rows can get wrong ids without an error.

MikroORM sends many rows in one `INSERT` and gives the first returned id to the first row, the second id to the second row, and so on. SQL Server does not promise this order. This is no setting of the server: [the documentation of SQL Server](https://learn.microsoft.com/en-us/sql/t-sql/queries/output-clause-transact-sql) says that it "doesn't guarantee the order in which rows are processed and returned". It can happen in every table whose id the database makes. We saw it from about 150 rows in one call, and in some tables from 50. That is a measurement and not a limit. PostgreSQL never did it in our tests.

The result is wrong data, and no error:

- **`flush()` saves children under the wrong parent.** The entities also hold the id of another row.
- **A column that the database fills,** such as a default, can hold the value of another row in the entity.
- **`em.insertMany()` returns the ids in the wrong order.**

You can do two things:

- **Set `useBatchInserts: false` in the configuration of MikroORM, only for the connection to SQL Server.** MikroORM then sends each row in an `INSERT` of its own. That is slower: 300 orders with one line each took about 2 s, and less than 0.1 s before. PostgreSQL does not need the setting. It does not help `em.insertMany(Order, items)` with plain objects.
- **Give the id in the service,** for example with `randomUUID()` for a `uuid` key. Children then get the right parent, also with `em.insertMany()`. Only the columns that the database fills can still be wrong in the entities. Read these rows again if you need such a column.

Or save the parents with `insertMany()` of the repository, and the children with the ids that it returns.

**Check the data that is already saved,** if a service saved many new rows at once on SQL Server, with `flush()`, `em.insertMany()` or an older version of the toolkit. Look for a value that both the parent and the child hold, such as an order number, and count the rows where it differs:

```sql
select count(*) from order_lines l join orders o on o.id = l.order_id where l.order_number <> o.order_number
```

If they share no value, compare a sample with the source of the data, such as the imported file.

## Conditions, sort and select

`condition`, `sort` and `select` take domain names. The repository translates them with the mapper, and a name that the mapper does not rename passes through as it is.

```typescript
const condition = ConditionBuilder.create<User>()
  .where('isActive').eq(true)
  .where('createdAt').gte(new Date('2026-01-01'))
  .orGroup((group) => group
    .where('name').like('A%')
    .where('email').like('%@example.com'))
  .build()

await users.findAll({ condition, sort: { createdAt: 'desc', id: 'desc' } })
await users.count(condition)
```

This finds active users created since January 2026 whose name starts with "A" or whose email address ends with "@example.com". With the type in `create<User>()`, TypeScript checks the field names. All operators are listed in the documentation of [`@cleverjs/condition-builder`](https://github.com/cleverJS/condition-builder).

> [!WARNING]
> A condition without any field matches every row. `delete()` and `update()` with `ConditionBuilder.create({}).build()` change the whole table. Check this before the call when the fields of a condition are optional.

- **A field with `undefined` or `null` is refused** when the condition is built. So a forgotten value neither widens the query nor finds the rows without a value. To look for these rows, write `.where('name').isNull()`, or `{ name: { $isnull: true } }` in `create()`.
- **An empty list is refused too:** `where('id').in([])` throws. A list of thousands of values can [fail on SQL Server](bulk-insert.md#how-many-rows-one-insert-takes).
- **`$ilike` ignores upper and lower case on PostgreSQL.** On SQL Server both repositories send `LIKE`, and the collation of the column decides. With `CI` in its name, as in the usual ones, the case is ignored there too.
- **The fields in `sort` count in the order you write them.** A name may have letters, digits, `_` and `.`. Another one is refused with `Invalid sort field name`.

A repository reads one table. For joins, grouping and window functions, write [a query of your own](complex-reads.md).

## One page of a list

A list in a user interface needs one page of rows and the total number. `listWithPagination()` gets both. It runs `findAll()` and `count()` at the same time:

```typescript
import { listWithPagination, Paginator } from '@cleverjs/toolkit'

const paginator = new Paginator({ page: 2, perPage: 20 })
const { items, total } = await listWithPagination(users, paginator, condition, { name: 'asc', id: 'asc' })
const pages = paginator.getPageCount()
```

**Always pass a sort, and end it with a unique field** such as the primary key. The database gives rows without an order, or with equal values, in any order. Then a row can be on two pages, or on none.

A missing sort is an error, `Sort is required when paginator is used`:

| Method | Needs `sort` when |
|---|---|
| `findAll()`, `findPartial()`, `listWithPagination()` | the paginator has a `perPage` above 1. The default is 10 |
| `stream()` | there is a paginator |

The total has its own rules:

- **The paginator keeps the total.** The next call with the same paginator does not count again. For a fresh number, make a new `Paginator`.
- **`new Paginator({ page, perPage, skipTotal: true })` does not count at all.** Then `total` is `-1`, which means "unknown". Use it when nobody looks at the number, because counting a large table takes time.
- **Inside a transaction, the two reads share one connection.** That is safe, but not faster.

The other methods of `Paginator` are in [utilities](utilities.md). For one page of a query with joins, see [complex reads](complex-reads.md).

## Repository hooks

Some fields are the same work on every write, such as the time of the last change. A hook fills them in one place, so that no service forgets them. In this example, an `Article` has an `id`, a `title`, `createdAt` and `updatedAt`, and `articleMapper` is its `FieldMapper`:

```typescript
import { IRepositoryHooks } from '@cleverjs/toolkit'
import { KnexRepository } from '@cleverjs/toolkit/knex'

const hooks: IRepositoryHooks<Article> = {
  beforeInsert: (data) => ({ ...data, createdAt: new Date(), updatedAt: null }),
  beforeUpdate: (data) => ({ ...data, updatedAt: new Date() }),
}

const articles = new KnexRepository<ArticleRow, Article, 'id' | 'createdAt' | 'updatedAt'>(scope, articleMapper, {
  table: 'articles',
  primary: ['id'],
  conditionRegistry,
  hooks,
})

await articles.insert({ title: 'Hello' })
```

| Hook | Runs in |
|---|---|
| `beforeInsert` | `insert()`, `insertMany()` and `bulkInsert()`, once for each row |
| `beforeUpdate` | `updateOne()`, `updateById()` and `update()`, once for each call |

- **A hook gets the data before the mapper,** so it works with domain names.
- **It returns the data to write, and it is synchronous.** The repository does not wait for a promise. Load what a hook needs before the call.
- **It does not run for queries that you send yourself** through `scope.getConnection()`.

`MikroRepository` takes `hooks` in its config in the same way.

## Write your own mapper

The built-in mappers only rename fields. When a value has another form in the database, implement `IMapper`. Here the domain has a price, and the table stores cents:

```typescript
import { IMapper, PropertySchema } from '@cleverjs/toolkit'

interface Product {
  sku: string
  price: number // 12.5
}

interface ProductRow {
  sku: string
  price_cents: number // 1250
}

class ProductMapper implements IMapper<Product, ProductRow> {
  public toDomain(row: ProductRow): Product {
    return { sku: row.sku, price: row.price_cents / 100 }
  }

  public toEntity(product: Product): ProductRow {
    return { sku: product.sku, price_cents: Math.round(product.price * 100) }
  }

  public toPersistence(changes: Partial<PropertySchema<Product>>): Partial<ProductRow> {
    const row: Partial<ProductRow> = {}
    if (changes.sku !== undefined) row.sku = changes.sku
    if (changes.price !== undefined) row.price_cents = Math.round(changes.price * 100)
    return row
  }

  public getFieldMapping(): Record<string, string> {
    return { price: 'price_cents' }
  }
}
```

| Method | The repository calls it for |
|---|---|
| `toDomain(entity)` | each row it returns, except in `findPartial()` and `insertMany()` |
| `toEntity(data)` | `insert()`, `insertMany()`, `bulkInsert()` |
| `toPersistence(changes)` | `updateOne()`, `updateById()`, `update()` |
| `getFieldMapping()` | the names in `condition`, `sort` and `select`. `undefined` means that no name differs |

`PropertySchema<T>` is `T` without its methods.

Four rules, and what happens without them:

- **`toPersistence()` gets only the fields that change.** Skip the missing ones, as above. A calculation with a missing value gives `NaN`.
- **`toPersistence()` returns a plain object, not an instance of a class.** An instance carries the default values of its class, and an update would overwrite columns with them. So the repository refuses it with an error.
- **`toPersistence()` returns every field that may be updated.** A field that it leaves out is not saved, and there is no error.
- **`getFieldMapping()` lists every renamed field.** Otherwise a query uses the domain name, and the database does not know it.

> [!WARNING]
> `getFieldMapping()` translates names, not values. With the mapper above, a condition `{ price: 12.5 }` becomes `price_cents = 12.5`. Give the condition the value as the database stores it, here `1250`.

With MikroORM, `toEntity()` returns an instance of the entity class, and `getFieldMapping()` gives property names, not column names.

## Each call works in its own EntityManager

This section is only about `MikroRepository`.

An `EntityManager` remembers the objects it has loaded and the changes it has not saved yet. If all calls of a request shared one, a write that failed could be sent again by the next write. So each repository call works in a new `EntityManager`, made with `em.fork()`. Inside `scope.transaction()` the fork still belongs to the transaction. `stream()` and `bulkInsert()` do not need a fork, because they go through Kysely.

For the code that calls the repository, this means:

- **To save a change, pass it to a repository method.** A change to an object that a read returned is not saved by a later write. This holds for a related entity, an item of its collection and a result of `findPartial()` too.
- **Two reads return two objects for the same related row.** Compare related entities by primary key, not with `===`.
- **Relations can still be loaded later.** `Reference.load()`, `Collection.init()` and `wrap(entity).init()` work on a result, also after its transaction has ended.
- **A job can use the repository without a `RequestContext`,** even when the scope was built on `orm.em`.
- **In a long transaction, let go of results you no longer need.** The memory of a result is free as soon as your code drops it. Results that you keep stay in memory, so process a large import in portions.

### Changes made through the EntityManager itself

`scope.getConnection()` returns the `EntityManager` of the request, or of the running transaction. What you change through it is not part of any repository call:

- **Outside a transaction,** a repository write does not save it. This is so for an entity from `scope.getConnection().findOne(...)` that you change, and for a new one from `em.create(...)`.
- **Inside `scope.transaction()`,** MikroORM saves it at the commit, after the writes of the repositories. An entity that you loaded through `scope.getConnection()` before the transaction and changed inside it is saved too. Do not save the same change through a repository as well, or it is saved twice.
- **After a rollback,** such an entity keeps the change, and the next `scope.transaction()` of the same request saves it. Load the entity again before you go on, for example when you write an error log after a failed transaction.

## Rare cases

### Related entities in the data you write

This is about `MikroRepository` and data with a relation, such as `novels.insert({ title, writer: ref(writer) })`.

`insert()`, `insertMany()`, `updateOne()` and `updateById()` replace a related entity that is already saved with a reference that has only its primary key. The same happens to a `ref()` to it. This has four consequences:

- **A change to the related entity is not saved with the write.** Save it through its own repository.
- **`toEntity()` of your mapper sees only the key of the related entity.** Its other fields are `undefined`. Compute what you need from them before the call, or in the `beforeInsert` hook.
- **A domain class with `#private` fields cannot carry a relation in an insert.** The write can fail with `Cannot read private member`, because the repository copies the object. Use TypeScript `private`, or pass a plain object.
- **A related entity that is new and has no key is passed on as it is.** When the write fails, this object keeps an id and counts as saved. A second try with it then fails on the foreign key. Create the object again, or save it in its own call first.

`bulkInsert()` does not take a related entity: give it the key. To use one mapper for `insertMany()` too, declare the relation with `mapToPk: true`. Then both methods take the key. A relation over several columns also needs a plain field for each column, see [What the rows must look like](bulk-insert.md#what-the-rows-must-look-like). Without `mapToPk: true`, `insertMany()` needs a reference such as `ref(writer)`, and fails for a plain key when the mapper creates the entity object. `update()` does not replace related entities either. For a polymorphic relation, it writes the id into the type column, so use `updateOne()` or `updateById()` there.

### Subscribers of MikroORM

A subscriber gets the `EntityManager` of the repository call as `args.em`. Reads through it, and rows added in `onFlush`, work inside and outside a transaction.

**A handler of a transaction event must catch its own errors,** for example when it sends a message after the commit. An error in `afterTransactionCommit` makes `scope.transaction()` reject, although everything is saved. An error in `afterTransactionStart` or `beforeTransactionRollback` keeps the connection for ever, and its locks too.

### A backslash at the end of a line on SQL Server

`MikroRepository` loses a backslash at the end of a line, together with the line break, for example in a shell script that is stored as text. This happens in `insert()`, `insertMany()` and all updates, because MikroORM writes the value into the text of the statement. `bulkInsert()` stores it correctly.

### A connection scope of your own

An `IConnectionScope` with its own `transaction()` gets no [rollback-only](transactions.md#what-rollback-only-does-not-cover). With MikroORM, relations also cannot be loaded after its transaction has ended. Let it call `transaction()` of `MikroConnectionScope` or `KnexConnectionScope` instead.

### Knex on a database that does not return the written row

PostgreSQL and SQL Server return the written row with the statement itself. MySQL does not, so `KnexRepository` reads it again with one more query. The result still has the default values and the changes of triggers.

After an `insert()`, the repository finds the row by the primary key in your data, or else by the id that MySQL reports. The second way works only for a key with one auto-increment column. If neither is there, `insert()` throws, although the row is already saved. Set `primary` in the config, and give the key in the data when the database does not make it.
