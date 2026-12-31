# Complex reads

`IRepository` reads one table with a `Condition`. A join, a grouping or a window function does not fit into it. Write such a query yourself, in Kysely (MikroORM) or in Knex, and put it into a class that takes the connection scope.

The scope is the object that opens transactions and knows the current connection: `MikroConnectionScope` or `KnexConnectionScope`. A query built on it runs in the same transaction as your repositories, so it sees what they have just written.

The examples add up the orders of each customer. They use MikroORM. With Knex, go to [The same class with Knex](#the-same-class-with-knex).

## Write the query in a class of its own

```typescript
import { MikroConnectionScope } from '@cleverjs/toolkit/mikro'
import { EntityManager } from '@mikro-orm/postgresql' // or '@mikro-orm/mssql'

interface IDatabase {
  orders: { id: number; customer_id: number; amount: string }
  customers: { id: number; name: string }
}

export class OrderTotalsReader {
  public constructor(private readonly scope: MikroConnectionScope) {}

  public async find() {
    return this.totals().selectAll().orderBy('name').orderBy('id').execute()
  }

  private totals() {
    const db = (this.scope.getConnection() as unknown as EntityManager).getKysely<IDatabase>()
    const totals = db
      .selectFrom('orders')
      .innerJoin('customers', 'customers.id', 'orders.customer_id')
      .select(['customers.id', 'customers.name', (eb) => eb.fn.sum<string>('orders.amount').as('total')])
      .groupBy(['customers.id', 'customers.name'])
      .as('totals')

    return db.selectFrom(totals)
  }
}
```

Create it with the scope that your repositories use:

```typescript
const scope = new MikroConnectionScope(orm.em)
const reader = new OrderTotalsReader(scope)

const rows = await reader.find() // [{ id: 7, name: 'Ana', total: '120.50' }, ...]
```

- **Ask the scope for the connection in each call,** as `totals()` does. `getConnection()` returns the open transaction, or the base connection when there is none. A Kysely instance kept in a field stays outside every transaction. It does not see the rows a transaction has written, and on SQL Server it can wait for their locks.
- **Import `EntityManager` from the driver package,** not from `@mikro-orm/core`. Only the one of the driver has `getKysely()`. `MikroConnectionScope` is typed with the core one, so the cast is needed. With `moduleResolution` set to `nodenext` or `bundler`, a plain `as EntityManager` is enough. With `node` it needs `as unknown as`, because TypeScript does not find all types of MikroORM 7 there.
- **`IDatabase` is your promise, not a check.** Kysely takes the types from it and does not compare them with the database. [What a row holds](#what-a-row-holds) says which types are right.
- **The filters of MikroORM do not apply to a query of `getKysely()`,** also not those that are on by default. Where such a filter hides deleted rows, or the rows of another tenant, write it into the query yourself. The warning in [Stream one table](streams.md#stream-one-table) is about the same filters.
- **Inside a transaction, do not catch an error of such a query.** The toolkit does not see it, so it does not make the transaction rollback-only: see [What rollback-only does not cover](transactions.md#what-rollback-only-does-not-cover). An error of [`scope.stream()`](streams.md) does.

For a test, type the scope as `Pick<MikroConnectionScope, 'getConnection' | 'stream'>`. Then an object with these two methods is enough.

## Filter with a `Condition`

A filter that comes from a user is usually a `Condition` of `@cleverjs/condition-builder` already. Apply it to your query with the adapter for Kysely. Register the adapter once, where the service creates its registry:

```typescript
import { AdapterType, ConditionAdapterRegistry, KyselyConditionAdapter } from '@cleverjs/condition-builder'

const conditions = new ConditionAdapterRegistry()
conditions.register(AdapterType.KYSELY, new KyselyConditionAdapter({ dialect: 'postgres' }))
```

The reader takes the registry in its constructor and gets two more methods:

```typescript
import { AdapterType, Condition, ConditionAdapterRegistry, KyselyConditionApplier } from '@cleverjs/condition-builder'

export class OrderTotalsReader {
  public constructor(
    private readonly scope: MikroConnectionScope,
    private readonly conditions: ConditionAdapterRegistry
  ) {}

  public async find(condition: Condition) {
    return this.filtered(condition).selectAll().orderBy('name').orderBy('id').execute()
  }

  private filtered(condition: Condition) {
    const filter = this.conditions.getSerializer<KyselyConditionApplier>(AdapterType.KYSELY).serialize(condition)
    return filter(this.totals())
  }

  private totals() {
    // as above
  }
}
```

**The filter names the columns of the subquery,** here `id`, `name` and `total`. This is why the grouping is a subquery: a plain `where` cannot test a sum. For other names in the filter, pass a mapping: `serialize(condition, { fieldMapping: { customer: 'name' } })`. A name that is no column of the subquery is an error of the database.

**A `Date` in the filter can miss rows** that MikroORM stored: on SQL Server, and on PostgreSQL in a `timestamp` column when the service does not run in UTC. [Stream a query of your own](streams.md#stream-a-query-of-your-own) says why, and what to give in its place. It holds for every query of your own, streamed or not.

## Read one page

For one table, `findAll({ paginator })` and `listWithPagination()` do this: see [One page of a list](repositories.md#one-page-of-a-list). For a query of your own, count the rows and read the page from the same filtered query. This method goes into the reader above, with `Paginator` imported from `@cleverjs/toolkit`:

```typescript
public async findPage(condition: Condition, paginator: Paginator) {
  const query = this.filtered(condition)
  if (!paginator.isSkipTotal()) {
    const { count } = await query.select((eb) => eb.fn.countAll().as('count')).executeTakeFirstOrThrow()
    paginator.setTotal(Number(count)) // PostgreSQL returns the count as a text
  }
  return query.selectAll().orderBy('name').orderBy('id').limit(paginator.getLimit()).offset(paginator.getOffset()).execute()
}
```

- **SQL Server has no `LIMIT`.** End the query there with `.offset(paginator.getOffset()).fetch(paginator.getLimit())` in place of `limit()` and `offset()`.
- **Sort by something unique,** or add the key as the last sort column, as here. Rows with equal sort values have no fixed order, so a row can appear on two pages or on none.
- **Run the two queries one after another** when the method can be called inside a transaction. A transaction has one connection: see [Rules inside a transaction](transactions.md#rules-inside-a-transaction). Outside one, `Promise.all` is fine.

## The same class with Knex

`KnexConnectionScope` needs no cast: `getConnection()` returns the `Knex` instance or the open transaction. The adapter for the filter is `KnexConditionAdapter`.

```typescript
import { AdapterType, Condition, ConditionAdapterRegistry, KnexConditionApplier } from '@cleverjs/condition-builder'
import { Paginator } from '@cleverjs/toolkit'
import { KnexConnectionScope } from '@cleverjs/toolkit/knex'
import { Knex } from 'knex'

interface ICustomerTotal {
  id: number
  name: string
  total: string
}

export class OrderTotalsReader {
  public constructor(
    private readonly scope: KnexConnectionScope,
    private readonly conditions: ConditionAdapterRegistry
  ) {}

  public async find(condition: Condition): Promise<ICustomerTotal[]> {
    return this.filtered(condition).orderBy(['name', 'id'])
  }

  public async findPage(condition: Condition, paginator: Paginator): Promise<ICustomerTotal[]> {
    const query = this.filtered(condition)
    if (!paginator.isSkipTotal()) {
      const [{ count }] = await query.clone().clearSelect().count({ count: '*' })
      paginator.setTotal(Number(count))
    }
    return query.orderBy(['name', 'id']).limit(paginator.getLimit()).offset(paginator.getOffset())
  }

  private filtered(condition: Condition): Knex.QueryBuilder {
    const db = this.scope.getConnection()
    const totals = db('orders')
      .join('customers', 'customers.id', 'orders.customer_id')
      .select('customers.id', 'customers.name')
      .sum({ total: 'orders.amount' })
      .groupBy('customers.id', 'customers.name')
      .as('totals')

    const query = db.select('*').from(totals)
    this.conditions.getSerializer<KnexConditionApplier>(AdapterType.KNEX).serialize(condition)(query)
    return query
  }
}
```

Create it with its own registry:

```typescript
import { AdapterType, ConditionAdapterRegistry, KnexConditionAdapter } from '@cleverjs/condition-builder'

const conditions = new ConditionAdapterRegistry()
conditions.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect: 'postgres' }))
const reader = new OrderTotalsReader(new KnexConnectionScope(knex), conditions)
```

- **`filtered()` is not `async`.** A Knex query runs when it is awaited, and an `async` method awaits what it returns. The caller would get rows in place of a query.
- **Count on a `clone()`.** A Knex query changes with each call, so without the copy the page query would count too.
- **`limit()` and `offset()` work on both databases.** Knex writes them for SQL Server in its own way.
- The rules on sorting, on running the two queries one after another and on errors inside a transaction are the same as with MikroORM.

## What a row holds

A query of your own gives the values as the driver sends them. `findAll()` of `MikroRepository` turns them into the types of the entity. Nothing does that here. The same holds for the rows of a [stream](streams.md).

| Type in the database | PostgreSQL, MikroORM | PostgreSQL, Knex | SQL Server, both |
|---|---|---|---|
| `bigint` | text | text | text |
| `count(*)` | text | text | number |
| `numeric`, `decimal` | text | text | number |
| a date or a time with a date | text | `Date` | `Date` |
| a time without a date | text | text | `Date` on 1970-01-01 |
| JSON | parsed value | parsed value | text |
| `uuid`, `uniqueidentifier` | text | text | text in upper case |

A service that sets type parsers of its own in the driver gets other values.

- **Convert a number that arrives as text before you calculate.** `'10.00' + '5.00'` is `'10.005.00'`. On PostgreSQL the `sum()` of integers or decimals is such a text too.
- **A large `decimal` on SQL Server is rounded,** because it arrives as a JavaScript number. When every digit counts, cast it to `varchar` in the query.
- **A time as text can lose its time zone.** With MikroORM on PostgreSQL, a `timestamp` column gives `'2026-07-01 10:00:00'`. `new Date()` reads such a text in the time zone of the process. The text of a `timestamptz` column has its offset, so `new Date()` reads it correctly.
- **Knex on PostgreSQL reads `date` and `timestamp` in the time zone of the process** too. On SQL Server both libraries read them as UTC by default.
- **A `Date` has milliseconds, the column often has more.** So do not use it as the last key when you [read a result in parts](streams.md#read-a-very-large-result).

## Read many rows

`find()` holds the whole result in memory. For an export or a report, read the same query row by row with `scope.stream()`: see [Streams](streams.md).
