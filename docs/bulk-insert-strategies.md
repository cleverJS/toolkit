# Bulk insert strategies

A strategy is the part of the toolkit that writes the rows of a [`bulkInsert()`](bulk-insert.md). The repository picks one for the database by itself, and most services never name it. This page is for the other cases: you need an option such as a longer timeout, your table does not work with the fast way, or you want to write the rows yourself.

You set the strategy in the configuration of the repository:

```typescript
import { MikroRepository, MssqlBulkLoadBulkInsertStrategy } from '@cleverjs/toolkit/mikro'

const priceRepo = new MikroRepository<PriceEntity, Price, 'id'>(scope, mapper, {
  entityClass: PriceEntity,
  conditionRegistry,
  bulkInsertStrategy: new MssqlBulkLoadBulkInsertStrategy({ timeout: 0 }),
})
```

`KnexRepository` has the same field. The strategies of the two repositories are different classes, because Knex and MikroORM reach the driver in different ways. So a strategy from `/knex` does not work in a `MikroRepository`.

- [Which strategy a repository uses](#which-strategy-a-repository-uses)
- [Choose the batches](#choose-the-batches)
- [PostgreSQL with Knex](#postgresql-with-knex-postgresbulkinsertstrategy)
- [PostgreSQL with MikroORM](#postgresql-with-mikroorm-postgrescopybulkinsertstrategy)
- [SQL Server with Knex](#sql-server-with-knex-mssqlbulkinsertstrategy)
- [SQL Server with MikroORM](#sql-server-with-mikroorm-mssqlbulkloadbulkinsertstrategy)
- [Options of BulkLoad](#options-of-bulkload)
- [Connections of your own](#connections-of-your-own)
- [An inspector of your own](#an-inspector-of-your-own)
- [Write a strategy](#write-a-strategy)

## Which strategy a repository uses

| Database | `KnexRepository`, from `/knex` | `MikroRepository`, from `/mikro` | How it writes |
|---|---|---|---|
| PostgreSQL | `PostgresBulkInsertStrategy` | `PostgresCopyBulkInsertStrategy` | `COPY … FROM STDIN` |
| SQL Server | `MssqlBulkInsertStrategy` | `MssqlBulkLoadBulkInsertStrategy` | `BulkLoad` of the driver `tedious` |
| any other | `FallbackBulkInsertStrategy` | `KyselyChunkedBulkInsertStrategy` | batches of `INSERT` |

`KnexRepository` reads the database from the `client` of the Knex configuration. `pg` and `postgresql` mean PostgreSQL, `mssql` and `tedious` mean SQL Server. Any other value, also `cockroachdb` or a client class of your own, gets the batches. `MikroRepository` asks Kysely.

A strategy keeps what it has read about the columns of a table. When you create repositories often, for example for each request, create the strategy once and pass the same one to all of them. Use it for one database only, because it remembers a table by its name.

## Choose the batches

Batches work wherever an `INSERT` works, but they are [much slower](bulk-insert.md#when-to-use-it). Choose them for a table that the fast way does not fit: a view without an `INSTEAD OF` trigger or a table with row level security on PostgreSQL, a rule that must run, or a missing right on SQL Server. For a small number of rows, `insertMany()` is an alternative.

```typescript
import { FallbackBulkInsertStrategy } from '@cleverjs/toolkit/knex'
import { KyselyChunkedBulkInsertStrategy } from '@cleverjs/toolkit/mikro'

const forKnex = { ...knexConfig, bulkInsertStrategy: new FallbackBulkInsertStrategy() }
const forMikro = { ...mikroConfig, bulkInsertStrategy: new KyselyChunkedBulkInsertStrategy() }
```

Both classes take one argument:

| Argument | Default | Meaning |
|---|---|---|
| `batchSize` | `1000` | Rows in one `INSERT`. It is lowered to [what the database takes](bulk-insert.md#how-many-rows-one-insert-takes). |

- **Outside a transaction, the batches before a failed one stay saved.** Call `bulkInsert()` inside `scope.transaction()` to save all rows or none.
- **`FallbackBulkInsertStrategy` gives the values to Knex as they are.** So turn an array for a JSON column into text with `JSON.stringify()` yourself, and on SQL Server a `bigint` into text with `String()`.
- **On SQLite with `useNullAsDefault`,** `undefined` is stored as `NULL`, as with `insert()`.

## PostgreSQL with Knex: `PostgresBulkInsertStrategy`

It has no options. It needs the packages `pg` and `pg-copy-streams`, and fails with an error that names the missing one.

## PostgreSQL with MikroORM: `PostgresCopyBulkInsertStrategy`

It runs on a connection of MikroORM. When `pg` or `pg-copy-streams` is missing, the rows go in batches.

| Option | Default | Meaning |
|---|---|---|
| `pool` | a connection of MikroORM | A `pg.Pool` of your own for a `COPY` outside a transaction. Inside a transaction, the rows always go through its connection. |
| `fallbackBatchSize` | `1000` | Rows in one batch when a package is missing. |
| `fallbackInTransaction` | none | Has no effect. `COPY` runs inside a transaction too. |

## SQL Server with Knex: `MssqlBulkInsertStrategy`

| Option | Default | Meaning |
|---|---|---|
| `timeout` | `requestTimeout` of the connection, 15 s | Milliseconds for the whole load after the first row. `0` means no limit. |
| `bulkOptions` | see [Options of BulkLoad](#options-of-bulkload) | Triggers, constraints, defaults and locks. |
| `cacheSchema` | `true` | Reads the columns of a table once. With `false`, each call reads them again, so a changed table needs no restart. |
| `inspector` | `MssqlSchemaInspector` | Tells the strategy which columns the table has. See [An inspector of your own](#an-inspector-of-your-own). |
| `onError` | none | `(connection, error) => void`, called when a load outside a transaction fails, before its connection is closed. An error it throws is ignored. |

**The table must consist of types that this strategy knows.** With a column of another type, such as `xml`, `geography`, `hierarchyid`, `sql_variant` or `rowversion`, the insert fails with `Unsupported MSSQL column type for bulk insert`. This also happens when your rows do not contain that column. Pass an inspector that leaves the column out, or choose the batches.

## SQL Server with MikroORM: `MssqlBulkLoadBulkInsertStrategy`

It needs [`onCreateConnection: allowBulkLoad`](installation.md#fast-bulk-inserts) in the configuration of MikroORM. Without it, the rows go in batches. SQL Server converts the values itself, so every type of column works.

| Option | Default | Meaning |
|---|---|---|
| `timeout` | `requestTimeout` of the connection, 60 s | Milliseconds for the whole load after the first row. `0` means no limit. |
| `bulkOptions` | see [Options of BulkLoad](#options-of-bulkload) | Triggers, constraints, defaults and locks. |
| `cacheSchema` | `true` | Reads the columns of a table once. With `false`, each call reads them again, so a changed table needs no restart. |
| `fallbackBatchSize` | `1000` | Rows in one batch when the rows go in batches. |
| `factory` | connections of MikroORM | Connections of your own for loads outside a transaction. See [Connections of your own](#connections-of-your-own). |
| `inspector` | `KyselyMssqlSchemaInspector` | Only with `factory`. Tells the strategy which columns the table has. |
| `fallbackInTransaction` | `true` | Only with `factory`. With `false`, a call inside a transaction fails instead of going in batches. |

## Options of BulkLoad

Both strategies for SQL Server take `bulkOptions`:

| Option | Default | Meaning |
|---|---|---|
| `checkConstraints` | `false` | Checks foreign keys and `CHECK` constraints. |
| `fireTriggers` | `false` | Runs the `INSERT` triggers of the table, and the `INSTEAD OF` trigger of a view. |
| `keepNulls` | `true` | Stores `null` as `NULL`. With `false`, `null` and `undefined` both give the default of the column. |
| `lockTable` | `false` | Locks the whole table during the load. |
| `order` | none | Says how the rows are sorted already, for example `{ sku: 'ASC' }`. It can make the load faster. The rows must contain this column, so an identity column fails (error 4817). Rows in another order fail too (error 4819). |

To load a table whose triggers and constraints must count:

```typescript
const strict = new MssqlBulkInsertStrategy({ bulkOptions: { checkConstraints: true, fireTriggers: true } })
```

In a measurement, 100,000 rows took 0.6 s with both options and 0.4 s without them.

## Connections of your own

`MikroRepository` can run `BulkLoad` on connections that you open, to keep a load off the pool of MikroORM. You need this only for that reason. Two things are then different:

- **Inside a transaction, the rows go in batches,** because your connection is not part of the transaction. This holds for `scope.transaction()` and for any other transaction of MikroORM.
- **The driver `tedious` converts the values,** as with Knex. A `Date` is stored in UTC, unless the options of your connection say otherwise. The strategy then knows only the [types of the Knex strategy](#sql-server-with-knex-mssqlbulkinsertstrategy), and leaves values for identity and computed columns out without an error.

```typescript
import { ITediousConnection, ITediousConnectionFactory, MssqlBulkLoadBulkInsertStrategy } from '@cleverjs/toolkit/mikro'
import { Connection } from 'tedious'

const factory: ITediousConnectionFactory = {
  acquire: () =>
    new Promise<ITediousConnection>((resolve, reject) => {
      const connection = new Connection(tediousConfig)
      connection.connect((error) => (error ? reject(error) : resolve(connection as ITediousConnection)))
    }),
  release: (connection) => connection.close?.(),
}

const strategy = new MssqlBulkLoadBulkInsertStrategy({ factory })
```

The strategy calls `release(connection, error)` after every load. When `error` is set, the load failed and the connection may be broken. So a factory with a pool must close this connection instead of giving it out again.

### Let the toolkit choose with your resources

`resolveMikroBulkInsertStrategy()` picks the strategy as the repository does, and takes your connections for each database. It helps when one service runs on several databases:

```typescript
import { resolveMikroBulkInsertStrategy } from '@cleverjs/toolkit/mikro'

const bulkInsertStrategy = resolveMikroBulkInsertStrategy({ kysely: orm.em.getKysely(), pgPool, mssqlFactory: factory })
```

| Field | Default | Meaning |
|---|---|---|
| `kysely` | required | Used only to find out the database. |
| `dialect` | what Kysely says | `'postgres'`, `'mssql'`, `'mysql'`, `'sqlite'` or `'unknown'`, for an adapter that the toolkit does not recognize. |
| `pgPool` | none | The `pool` of `PostgresCopyBulkInsertStrategy`. |
| `mssqlFactory` | none | The `factory` of `MssqlBulkLoadBulkInsertStrategy`. |
| `fallbackBatchSize` | `1000` | Rows in one batch, where the rows go in batches. |

`resolveBulkInsertStrategy(knex)` from `/knex` does the same for Knex. It takes no options.

## An inspector of your own

An inspector tells a strategy for SQL Server which columns the table has. The one of the toolkit reads them from the database. Write your own to leave out a column that the strategy does not know, or to save the query:

```typescript
import { IMssqlSchemaInspector, MssqlBulkInsertStrategy, resolveTediousDataType } from '@cleverjs/toolkit/knex'

const inspector: IMssqlSchemaInspector = {
  inspect: (_table) =>
    Promise.resolve([
      {
        name: 'name',
        type: resolveTediousDataType('nvarchar'),
        options: { length: 100, nullable: false },
        isIdentity: false,
        isComputed: false,
        hasDefault: false,
      },
    ]),
}

const strategy = new MssqlBulkInsertStrategy({ inspector })
```

- **List every column that the rows contain.** The insert fails for a field without a column.
- **`options` holds** `nullable`, `length` for text and bytes (in characters for `nvarchar`, `Infinity` for `max`), and `precision` and `scale` for `decimal`. Without `scale`, the driver cuts the fraction off.
- **Set `hasDefault` for each column.** A column without it is treated as one that has a default. Then `bulkInsert()` refuses `undefined` in some of the rows.

## Write a strategy

Write one to send the rows somewhere else, or to do something around the load. Usually it changes the target and hands the rows on to a strategy of the toolkit.

The repository does its part before and after, for your strategy too. It runs the hook and the mapper, checks that all rows have the same fields, and applies `idleMs`. It destroys the source after an error and refuses other calls of the transaction. For a source without rows it returns 0 and does not call the strategy.

Your strategy has to do three things:

- Read the whole `stream`.
- Return the number of rows.
- Let every error reach the caller. An error of the strategy makes a transaction rollback-only.

### For MikroRepository

This one loads the rows into another table:

```typescript
import { IMikroBulkInsertStrategy, PostgresCopyBulkInsertStrategy } from '@cleverjs/toolkit/mikro'

const copy = new PostgresCopyBulkInsertStrategy()

const intoStaging: IMikroBulkInsertStrategy = {
  execute: (context) => copy.execute({ ...context, table: 'staging' }),
}
```

`execute()` gets one object, the context:

| Field | Meaning |
|---|---|
| `kysely` | The Kysely of the call. Inside `scope.transaction()` it is the one of the transaction. |
| `isInTransaction` | `true` inside a transaction of MikroORM. |
| `table` | The table, with its schema when it is not the default one. |
| `stream` | The rows as the mapper returned them. The keys are names of properties. |
| `objectToDBmapping` | The column for each property. |
| `valueAsSent` | Encodes a `Date` and JSON as the toolkit sends them. Pass it on with the rest, or the values can be stored in another form. |

The strategy can also open a transaction of its own and pass it on, but only when the call is not in one already. This makes batches save all rows or none:

```typescript
import { IMikroBulkInsertStrategy, KyselyChunkedBulkInsertStrategy } from '@cleverjs/toolkit/mikro'

const batches = new KyselyChunkedBulkInsertStrategy()

const allOrNone: IMikroBulkInsertStrategy = {
  execute: (context) =>
    context.isInTransaction
      ? batches.execute(context)
      : context.kysely.transaction().execute((transaction) => batches.execute({ ...context, kysely: transaction })),
}
```

### For KnexRepository

```typescript
import { IBulkInsertOptions, IBulkInsertStrategy } from '@cleverjs/toolkit'
import { PostgresBulkInsertStrategy } from '@cleverjs/toolkit/knex'
import type { Knex } from 'knex'
import type { PassThrough } from 'node:stream'

class IntoStaging implements IBulkInsertStrategy<Knex> {
  readonly #copy = new PostgresBulkInsertStrategy()

  public execute<T>(knex: Knex, stream: PassThrough & AsyncIterable<T>, options: IBulkInsertOptions): Promise<number> {
    return this.#copy.execute(knex, stream, { ...options, table: 'staging' })
  }
}
```

`knex` is the transaction inside `scope.transaction()`. `options` holds `table` and `objectToDBmapping`, which has the column for each field of the rows.

### Names of tables

A dot in the name separates the schema from the table: `import.prices`. The strategies quote the parts, with one exception: `BulkLoad` with `KnexRepository`, or with a `factory`, takes the name as it is. When a name there has a hyphen or a space, or is a reserved word, write the brackets yourself: `table: '[price-list]'`. Without them the insert fails with an `AggregateError` that has no message, and the reason is in `error.errors`.

On SQL Server, a name without a schema means the default schema of the database user. The names of columns are compared without case there, and an exact match wins.

`MikroRepository` finds the schema as MikroORM does: from the entity, else from the `EntityManager`, else from the configuration. One case can surprise. When the entity itself names the default schema, such as `public`, `insert()` leaves that name out, but `bulkInsert()` and `stream()` use it. They then reach another table when the `search_path` finds a table of the same name in another schema first.
