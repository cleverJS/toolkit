# @cleverjs/toolkit

A backend service soon mixes its business rules with database code. Every function takes a `trx` argument, table columns leak into the services, and each large import is written from scratch. `@cleverjs/toolkit` is a TypeScript library that keeps the database side in one place. Your services work with repositories and transactions, and do not call the ORM.

It is for Node.js services that use [Knex](https://knexjs.org) or [MikroORM 7](https://mikro-orm.io) with PostgreSQL or SQL Server.

## Example

An order and its items must be saved together, or not at all. The service below knows only two interfaces, `IRepository` and `IConnectionScope`. It passes no transaction object around: a repository call finds the open transaction by itself.

```typescript
import { ConditionBuilder } from '@cleverjs/condition-builder'
import { IConnectionScope, IRepository } from '@cleverjs/toolkit'

interface IOrder { id: number; customerName: string }
interface IItem { orderId: number; product: string }

class OrderService {
  constructor(
    private readonly scope: IConnectionScope,
    private readonly orders: IRepository<IOrder, 'id'>,
    private readonly items: IRepository<IItem>
  ) {}

  place(customerName: string, products: string[]): Promise<IOrder> {
    return this.scope.transaction(async () => {
      const order = await this.orders.insert({ customerName })
      await this.items.insertMany(products.map((product) => ({ orderId: order.id, product })))
      return order
    })
  }

  ordersOf(customerName: string): Promise<IOrder[]> {
    const condition = ConditionBuilder.create({ customerName }).build()
    return this.orders.findAll({ condition, sort: { id: 'desc' } })
  }
}
```

If saving the items fails, the order is rolled back too, and the caller gets the error of the database.

The database side is set up once, where the service starts:

```typescript
import { AdapterType, ConditionAdapterRegistry, KnexConditionAdapter } from '@cleverjs/condition-builder'
import { FieldMapper } from '@cleverjs/toolkit'
import { KnexConnectionScope, KnexRepository } from '@cleverjs/toolkit/knex'
import knex from 'knex'

interface IOrderRow { id: number; customer_name: string }
interface IItemRow { order_id: number; product: string }

const scope = new KnexConnectionScope(knex({ client: 'pg', connection: process.env.DATABASE_URL }))
const conditionRegistry = new ConditionAdapterRegistry()
conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter())

const orders = new KnexRepository<IOrderRow, IOrder, 'id'>(scope, new FieldMapper({ customerName: 'customer_name' }), {
  table: 'orders',
  primary: ['id'],
  conditionRegistry,
})
const items = new KnexRepository<IItemRow, IItem>(scope, new FieldMapper({ orderId: 'order_id' }), {
  table: 'order_items',
  conditionRegistry,
})

const orderService = new OrderService(scope, orders, items)
```

- **The mapper** translates between the names of your code and the columns of the table. List only the names that differ.
- **The registry** holds the adapter that turns a search condition, as in `ordersOf()`, into a Knex query. A new registry is empty, and without the adapter the first call with a condition fails.
- **The scope** keeps track of the open transaction. Give the same instance to all repositories. A Knex query of your own joins the transaction only when you build it on `scope.getConnection()`: see [Complex reads](docs/complex-reads.md).
- **The tables** of the example are `orders (id, customer_name)` with a generated `id`, and `order_items (order_id, product)`.

In a service that runs as ES modules, `@cleverjs/condition-builder` needs [another form of import](docs/installation.md#es-modules).

With MikroORM you create `MikroConnectionScope` and `MikroRepository` instead, with [the adapters for MikroORM](docs/repositories.md), and `OrderService` stays as it is. For another library, implement `IRepository` and `IConnectionScope` yourself. The toolkit has no other implementation.

## What it solves

- **Transactions without a `trx` argument.** Every repository call inside `scope.transaction()` joins the transaction. When a database error is caught by mistake, the transaction still rolls back and does not save half of the work.
- **Domain objects without column names.** A mapper stands between your objects and the table, so a renamed column changes one file.
- **Large imports.** `bulkInsert()` takes a stream of rows and uses `COPY` on PostgreSQL and `BulkLoad` on SQL Server.
- **Large reads.** `stream()` gives the rows one after another, so a big result does not fill the memory.
- **"Read, decide, write" by two requests at once.** A named lock lets them through one by one.
- **Database errors.** One function each recognises a unique violation, a foreign key violation and a deadlock, on both databases.
- **Small helpers.** Page numbers, deep copies, streams and plain objects.

## Install

You need Node.js 22.17 or later. The package is in GitHub Packages, which asks for a token even for a public package.

1. Send the scope `@cleverjs` to that registry, in the `.npmrc` of your project:

   ```ini
   @cleverjs:registry=https://npm.pkg.github.com
   ```

2. Put a GitHub personal access token (classic) with the scope `read:packages` into the `.npmrc` of your home directory:

   ```ini
   //npm.pkg.github.com/:_authToken=<your token>
   ```

3. Install the toolkit with its peer packages. For Knex on PostgreSQL:

   ```bash
   pnpm add @cleverjs/toolkit @cleverjs/condition-builder "knex@~3.3.0" pg
   ```

   For `bulkInsert()`, also add `pg-copy-streams`.

[Installation](docs/installation.md) has the packages for MikroORM and SQL Server, and the token in CI. The versions are narrow on purpose, and that page says why.

## Documentation

| Page | What you find there |
|---|---|
| [Installation](docs/installation.md) | Registry, packages for each database library, entry points, supported versions |
| [Repositories](docs/repositories.md) | Creating a repository, mappers, conditions, hooks, lists with pages |
| [Transactions](docs/transactions.md) | What a transaction guarantees, the rules inside it, retries |
| [Named locks](docs/named-locks.md) | Letting only one request at a time do a piece of work |
| [Database errors](docs/database-errors.md) | Recognising a unique violation, a foreign key violation, a deadlock |
| [Complex reads](docs/complex-reads.md) | Joins, grouping and other queries of your own |
| [Streams](docs/streams.md) | Reading large results row by row, reports |
| [Bulk insert](docs/bulk-insert.md) | Writing many rows, what they must look like, what happens when it fails |
| [Bulk insert strategies](docs/bulk-insert-strategies.md) | Options such as a timeout, choosing batches, a strategy of your own |
| [Utilities](docs/utilities.md) | `Paginator`, `Cloner`, `writeRow` and the small helpers |
| [Library workarounds](docs/library-workarounds.md) | What the toolkit does because of faults in Knex, MikroORM, Kysely and the drivers, and what a service must avoid itself |
| [What to test](docs/what-to-test.md) | For a change of the toolkit itself: which questions found the faults that the suite missed |

**Upgrading?** [CHANGELOG.md](CHANGELOG.md) lists what changed in each version. From 3.x, follow [Upgrading to 4.0](docs/upgrading-to-4.0.md) first.

**Working on the toolkit itself?** [Development](docs/development.md) explains the source tree, the tests and the checks. The [decision records](docs/adr/README.md) say why transactions, streams and bulk inserts work as they do.

**AI agents** find a compact API reference in [AGENTS_INSTRUCTION.md](AGENTS_INSTRUCTION.md).

## License

MIT
