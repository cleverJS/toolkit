# @cleverjs/toolkit

A TypeScript infrastructure toolkit for building backend applications with swappable repository implementations. Decouple your business logic from any specific ORM or query builder — switch between Knex, MikroORM, Prisma, or anything else without touching your services.

Upgrading from 3.x? Read [Migrating from 3.x to 4.0](#migrating-from-3x-to-40) first.

## Why

Backend applications accumulate infrastructure concerns that are tedious to build correctly every time: transaction propagation, domain/DB entity mapping, high-volume bulk inserts, paginated listing. This toolkit solves these problems once.

**What you get:**

- **Connection scoping** — `AsyncLocalStorage`-based transaction propagation. No passing `trx` through every function; nested calls automatically become savepoints. A database error caught inside a transaction no longer lets it commit.
- **Repository + Mapper pattern** — generic CRUD interface (`IRepository`) with clean separation between domain models (camelCase) and database entities (snake_case). Your services depend on the interface, not the ORM.
- **Swappable implementations** — `KnexRepository` and `MikroRepository` implement the same interface. Switch between Knex, MikroORM, or your own implementation without touching business logic.
- **Bulk insert strategies** — PostgreSQL `COPY FROM STDIN` and SQL Server `BulkLoad` (TDS BCP) for high-volume loading, batched `INSERT` fallback, extensible per database.
- **Utilities** — pagination, deep cloning, stream helpers, object manipulation.

## Installation

```bash
pnpm add @cleverjs/toolkit
```

### Peer Dependencies

Every peer dependency except `@cleverjs/condition-builder` is **optional** — install only what you need. Projects using only the utilities pull in no ORM or driver packages, and database drivers are loaded on first use rather than at import (see [Export Subpaths](#export-subpaths)), so an MSSQL driver is never required by a Postgres-only service.

**For Knex repositories:**

```bash
pnpm add @cleverjs/condition-builder knex pg
```

**For MikroORM repositories (v7.2.13+):**

```bash
pnpm add @cleverjs/condition-builder @mikro-orm/core @mikro-orm/postgresql "kysely@^0.29.9"   # or @mikro-orm/mssql
```

The `@mikro-orm/core` peer range is `^7.2.13`. Keep the driver package (`@mikro-orm/postgresql` or `@mikro-orm/mssql`) on the same version as `@mikro-orm/core`. [Migrating from 3.x to 4.0](#raise-mikroorm-and-its-driver-package-to-7213-or-later) says why.

The toolkit replaces internal methods of Knex and reads Kysely's results directly, so it admits only versions close to those it was tested with: `knex` 3.3, `kysely` 0.29 from 0.29.9, `tedious` 20. A peer warning about one of them means that this version was not tested.

The toolkit supports PostgreSQL 17 and later, and is tested on PostgreSQL 18.

Entities are recommended to be declared via the `defineEntity()` builder from `@mikro-orm/core` — it's the path MikroORM v7 recommends for new projects, needs no `reflect-metadata`, no tsconfig decorator flags, and is fully type-inferred. If you prefer decorators, install `@mikro-orm/decorators` separately and import from `/legacy` (TypeScript experimental, needs `reflect-metadata` + `metadataProvider: ReflectMetadataProvider`) or `/es` (stage-3 standard).

> **MikroORM v6 users:** v7 replaces Knex with Kysely under the hood. `em.getKnex()` is gone — use `em.getKysely()`. `@mikro-orm/knex` no longer exists as a separate package. See [`MikroORM 7 release notes`](https://mikro-orm.io/blog/mikro-orm-7-released).

**For PostgreSQL bulk insert (streaming COPY):**

```bash
pnpm add pg pg-copy-streams
```

With these packages, `bulkInsert()` of both repositories uses `COPY` on PostgreSQL. You configure nothing. When one of them is missing, `KnexRepository.bulkInsert()` throws an error that names it. `MikroRepository.bulkInsert()` still works, but it inserts in batches, which is several times slower. It then prints one warning per process.

**For SQL Server bulk insert (TDS BulkLoad):**

```bash
pnpm add tedious    # v20, for Knex; @mikro-orm/mssql brings its own
```

`KnexRepository.bulkInsert()` then uses `BulkLoad`, and you configure nothing. With MikroORM, add one line to its configuration, so that the toolkit can run `BulkLoad` on the connections of MikroORM:

```typescript
import { allowBulkLoad } from '@cleverjs/toolkit/mikro'

const orm = await MikroORM.init({
  // ...
  onCreateConnection: allowBulkLoad,
})
```

Without this line, `MikroRepository.bulkInsert()` still works, but it inserts in batches. In our measurement, 200,000 rows then took about 40 s instead of 1.2 s. It then prints one warning per process, also when `allowBulkLoad` comes from another installed copy of the toolkit than the repository. On another database the line does nothing, so one configuration can serve several. If your configuration has an `onCreateConnection` of its own, call ours inside it:

```typescript
onCreateConnection: async (connection) => {
  await allowBulkLoad(connection)
  // your own code
}
```

**For utilities only (Cloner, Paginator, helpers):**

No additional dependencies required.

### Condition Builder

All repository query methods accept a `Condition` object from [`@cleverjs/condition-builder`](https://www.npmjs.com/package/@cleverjs/condition-builder) — a separate package that builds WHERE clauses for both Knex and MikroORM from the same input:

```typescript
import { Condition, ConditionBuilder } from '@cleverjs/condition-builder'

// Simple equality
const condition = ConditionBuilder.create({ name: 'Alice', age: 30 }).build()

// The condition is ORM-agnostic — repositories serialize it for their specific adapter
await repository.findAll({ condition })
```

The condition builder is what makes `IRepository` truly ORM-independent: your services build conditions once, and each repository implementation serializes them to its native query format.

> **Note:** Conditions, sort and select take **domain field names** (e.g. `isActive` instead of `is_active`). When the mapper renames fields (e.g. `FieldMapper`, `MikroFieldMapper`), the repository translates the names with its `getFieldMapping()`. Fields not in the mapping pass through unchanged.

## Architecture

```
src/
├── infrastructure/
│   ├── IRepository.ts          # Generic repository interface
│   ├── Knex.repository.ts      # Knex implementation
│   ├── Mikro.repository.ts     # MikroORM implementation
│   ├── scope/                  # Transaction scoping (AsyncLocalStorage)
│   │   ├── IConnectionScope.ts
│   │   ├── ITransactionLock.ts
│   │   ├── KnexConnectionScope.ts
│   │   ├── LockNotGrantedError.ts
│   │   ├── MikroConnectionScope.ts
│   │   └── TransactionRolledBackError.ts
│   ├── database-errors.ts      # isUniqueViolation, isForeignKeyViolation, isDeadlock
│   ├── mapper/                 # Built-in mapper implementations
│   │   ├── IdentityMapper.ts
│   │   ├── FieldMapper.ts
│   │   ├── MikroIdentityMapper.ts
│   │   └── MikroFieldMapper.ts
│   ├── stream/                 # Reader behind stream() and scope.stream()
│   └── bulk-insert/                # Bulk insert strategies
│       ├── IBulkInsertStrategy.ts          # KnexRepository side
│       ├── resolveBulkInsertStrategy.ts
│       ├── knex/                           # used by KnexRepository
│       │   ├── PostgresBulkInsertStrategy.ts
│       │   ├── FallbackBulkInsertStrategy.ts
│       │   ├── MssqlBulkInsertStrategy.ts
│       │   └── mssql/
│       │       ├── MssqlSchemaInspector.ts
│       │       └── sqlTypeMap.ts
│       ├── shared/                         # used by both: the flow of bulkInsert(), COPY, BulkLoad, limits
│       └── mikro/                          # Kysely-based (used by MikroRepository, v7+)
│           ├── IMikroBulkInsertStrategy.ts
│           ├── valueAsSentBy.ts            # a Date, JSON and a generated key as the driver gets them
│           ├── KyselyChunkedBulkInsertStrategy.ts
│           ├── PostgresCopyBulkInsertStrategy.ts
│           ├── MssqlBulkLoadBulkInsertStrategy.ts
│           ├── allowBulkLoad.ts            # lets BulkLoad run on the connections of MikroORM
│           ├── KyselyMssqlSchemaInspector.ts
│           ├── detectKyselyDialect.ts
│           └── resolveMikroBulkInsertStrategy.ts
└── utils/
    ├── Paginator.ts
    ├── list-with-pagination.ts
    └── clone/                  # Deep cloning with strategy pattern
```

Why transactions, streams and bulk inserts work the way they do, and what else was considered, is written down in [`docs/adr/`](https://github.com/cleverJS/toolkit/tree/main/docs/adr):

- [0001](docs/adr/0001-transactions-are-rollback-only.md): a failed repository call makes the transaction rollback-only
- [0002](docs/adr/0002-stream-of-one-query-without-a-transaction.md): a service streams one query without a transaction
- [0003](docs/adr/0003-streams-read-with-our-own-reader.md): streams read the rows with our own reader
- [0004](docs/adr/0004-early-stop-ends-the-query.md): a stream in a transaction is read alone, and an early stop ends its query
- [0005](docs/adr/0005-own-request-queue-for-knex-on-sql-server.md): a Knex transaction on SQL Server has its own request queue
- [0006](docs/adr/0006-bulk-insert-writes-ready-rows.md): `bulkInsert()` writes rows that are ready

## Core Concepts

### Repository + Mapper

`IRepository<DomainEntity, PrimaryKey>` is the interface your services depend on. It provides standard CRUD operations:

```typescript
interface IRepository<DomainEntity, PrimaryKey extends keyof DomainEntity = never> {
  findOne(condition: Condition): Promise<DomainEntity | null>
  findById(id: TPrimaryKeyPayload): Promise<DomainEntity | null>
  findAll(payload?: IFindAll): Promise<DomainEntity[]>
  findPartial<R>(payload: IFindAllWithSelect): Promise<R[]>
  count(condition?: Condition): Promise<number>
  insert(data: Omit<DomainEntity, PrimaryKey>): Promise<DomainEntity>
  updateOne(condition: Condition, data: Partial<...>): Promise<DomainEntity>
  updateById(id: TPrimaryKeyPayload, data: Partial<...>): Promise<DomainEntity>
  update(condition: Condition, data: Partial<...>): Promise<number>
  delete(condition: Condition): Promise<number>
  deleteById(id: TPrimaryKeyPayload): Promise<number>
  insertMany(items: Omit<DomainEntity, PrimaryKey>[]): Promise<...>
  bulkInsert(stream: Readable & AsyncIterable<DomainEntity>): Promise<number>
  stream<R>(payload: IFindAllWithSelect, options?: { idleMs?: number }): Readable & AsyncIterable<R>
}
```

**Primary-key shortcuts.** `findById`, `updateById`, and `deleteById` are sugar over `findOne`/`updateOne`/`delete` with a condition built from the repository's primary key — no `ConditionBuilder.create({ id }).build()` boilerplate:

```typescript
const user = await repository.findById(42)
await repository.updateById(42, { name: 'New name' })
const deleted = await repository.deleteById(42) // 0 or 1

// Composite primary key: pass one value per key column.
// Keys must match `repository.primary` exactly (DB-side names).
await orderItems.findById({ orderId: 1, productId: 2 })
```

They throw (never fall back to a broader filter) when the repository has no primary key configured, the id is `null`/`undefined`, a composite key gets a scalar, or the object payload misses a key column / contains extra keys — so a bad payload can never make `deleteById` touch rows it didn't target. The underlying helper is exported as `buildPrimaryKeyCondition(primary, id)` for custom `IRepository` implementations.

`IMapper<DomainEntity, DBEntity>` separates your domain models from database entities. `PropertySchema<T>` is a utility type that strips methods from `T`, keeping only data properties.

> **KnexRepository dialect note.** `insert` and `updateOne` use `INSERT/UPDATE ... RETURNING` where the dialect supports it (PostgreSQL, MSSQL). On dialects without RETURNING (e.g. MySQL) they transparently **re-fetch** the row with one extra SELECT, so the returned entity still reflects DB defaults and triggers. The inserted row is identified by the primary-key values from the payload when present; otherwise by the driver-reported `insertId` — trusted only on the MySQL family, for a single-column primary key, and when the value is a positive integer (MySQL reports `0` when the table has no auto-increment column). If neither identifies the row, a descriptive error is thrown — configure `primary` in the repository config.
>
> `updateOne` runs a SELECT followed by an UPDATE; if the row is deleted in between it throws `Entity to update was deleted concurrently`. Wrap the call in `scope.transaction()` when the race must be prevented rather than detected.

```typescript
interface IMapper<DomainEntity, DBEntity> {
  toDomain(entity: DBEntity): DomainEntity
  toEntity(data: DomainEntity): DBEntity
  toPersistence(domain: Partial<PropertySchema<DomainEntity>>): Partial<DBEntity>
  getFieldMapping(): Record<string, string> | undefined
}
```

`getFieldMapping()` returns a `Record<domainField, dbField>` when the mapper renames fields, or `undefined` for identity mappers. Repositories use this to translate sort keys, select fields, and condition field names. For `KnexRepository` a `dbField` is the name of a column. For `MikroRepository` it is the name of a property of the entity.

**Example — defining a domain model, DB entity, and mapper:**

```typescript
import { IMapper, PropertySchema } from '@cleverjs/toolkit'

// Domain model — what your services work with
interface User {
  email: string
  name: string
  age: number
  isActive: boolean
  createdAt: Date
}

// DB entity — what the database stores
interface UserDBEntity {
  email: string
  name: string
  age: number
  is_active: boolean
  created_at: Date
}

// Mapper — converts between the two
class UserMapper implements IMapper<User, UserDBEntity> {
  toDomain(entity: UserDBEntity): User {
    return {
      email: entity.email,
      name: entity.name,
      age: entity.age,
      isActive: entity.is_active,
      createdAt: entity.created_at,
    }
  }

  toEntity(data: User): UserDBEntity {
    return {
      email: data.email,
      name: data.name,
      age: data.age,
      is_active: data.isActive,
      created_at: data.createdAt,
    }
  }

  toPersistence(domain: Partial<PropertySchema<User>>): Partial<UserDBEntity> {
    const entity: Partial<UserDBEntity> = {}
    if (domain.name !== undefined) entity.name = domain.name
    if (domain.age !== undefined) entity.age = domain.age
    if (domain.isActive !== undefined) entity.is_active = domain.isActive
    return entity
  }

  getFieldMapping(): Record<string, string> | undefined {
    return { isActive: 'is_active', createdAt: 'created_at' }
  }
}
```

### Built-in Mappers

For most cases you don't need a hand-written mapper. The toolkit provides four built-in implementations:

| Mapper | Use case |
|---|---|
| `IdentityMapper<Entity>` | Knex — domain and DB shapes are identical |
| `FieldMapper<Domain, DBEntity>` | Knex — domain and DB have different field names |
| `MikroIdentityMapper<Domain, DBEntity>` | MikroORM — same field names, produces class instances |
| `MikroFieldMapper<Domain, DBEntity>` | MikroORM — different field names, produces class instances |

**Knex — same field names (identity mapping):**

```typescript
import { IdentityMapper } from '@cleverjs/toolkit'

const mapper = new IdentityMapper<User>()

// Optionally restrict which fields are mapped
const mapper = new IdentityMapper<User>(['email', 'name', 'age'])
```

**Knex — different field names:**

```typescript
import { FieldMapper } from '@cleverjs/toolkit'

// Keys are domain field names, values are DB column names.
// Only differing fields need to be listed — matching names pass through automatically.
const mapper = new FieldMapper<User, UserDBEntity>({
  isActive: 'is_active',
  createdAt: 'created_at',
})
```

**MikroORM — same field names:**

MikroORM's identity map and change tracking require entity class instances, not plain objects. The `Mikro*` mappers call `new EntityClass()` + `Object.assign()` in `toEntity()` to satisfy this. That's why they take two type parameters (`Domain` and `DBEntity`) even when field names match — the domain is a plain interface while the DB entity is a class extending `BaseEntity`:

```typescript
import { MikroIdentityMapper } from '@cleverjs/toolkit'

const mapper = new MikroIdentityMapper<User, UserEntity>(UserEntity)
```

**MikroORM — different field names:**

```typescript
import { MikroFieldMapper } from '@cleverjs/toolkit'

// Keys are domain field names, values are property names of the entity, not column names.
const mapper = new MikroFieldMapper<User, UserEntity>(UserEntity, {
  isActive: 'active',
  createdAt: 'created',
})
```

You need it only when the entity names its properties in another way than the domain. A property `isActive` with the column `is_active` works with `MikroIdentityMapper`, because MikroORM knows the column.

You can always implement `IMapper` directly for complex transformations (computed fields, nested objects, etc.) — the built-in mappers cover the common case of flat field renaming.

**Creating a repository — Knex:**

```typescript
import { FieldMapper } from '@cleverjs/toolkit'
import { KnexConnectionScope, KnexRepository } from '@cleverjs/toolkit/knex'
import { ConditionAdapterRegistry } from '@cleverjs/condition-builder'
import knex from 'knex'

const db = knex({ client: 'pg', connection: '...' })
const scope = new KnexConnectionScope(db)
const mapper = new FieldMapper<User, UserDBEntity>({ isActive: 'is_active', createdAt: 'created_at' })
const conditionRegistry = new ConditionAdapterRegistry()
const userRepo = new KnexRepository<UserDBEntity, User>(scope, mapper, {
  table: 'users',
  primary: ['email'],
  conditionRegistry,
})
```

**Creating a repository — MikroORM (v7):**

```typescript
import { MikroIdentityMapper } from '@cleverjs/toolkit'
import { MikroConnectionScope, MikroRepository } from '@cleverjs/toolkit/mikro'
import { AdapterType, ConditionAdapterRegistry, KyselyConditionAdapter, MikroOrmConditionAdapter } from '@cleverjs/condition-builder'
import { MikroORM } from '@mikro-orm/core'
import { PostgreSqlDriver } from '@mikro-orm/postgresql'

const orm = await MikroORM.init({
  driver: PostgreSqlDriver,
  entities: [UserSchema],
  dbName: 'app',
  host: 'localhost', port: 5432, user: '...', password: '...',
})

const em = orm.em.fork()
const scope = new MikroConnectionScope(em)
const mapper = new MikroIdentityMapper<User, UserEntity>(UserEntity)

const conditionRegistry = new ConditionAdapterRegistry()
conditionRegistry.register(AdapterType.MIKROORM, new MikroOrmConditionAdapter())
conditionRegistry.register(AdapterType.KYSELY, new KyselyConditionAdapter())  // needed for repo.stream()

const userRepo = new MikroRepository<UserEntity, User>(scope, mapper, {
  entityClass: UserEntity,
  conditionRegistry,
})
```

The entity is declared via `defineEntity()` — no decorators, no `reflect-metadata`:

```typescript
import { BaseEntity, defineEntity } from '@mikro-orm/core'

class UserEntity extends BaseEntity {
  id?: number
  name: string = ''
}

const UserSchema = defineEntity({
  class: UserEntity,
  tableName: 'users',
  properties: (p) => ({
    id: p.integer().primary().autoincrement(),
    name: p.string(),
  }),
})
```

Pass `UserSchema` to `MikroORM.init({ entities: [...] })`. Keep using the class (`UserEntity`) wherever the toolkit asks for `entityClass` or a mapper constructor — `defineEntity({ class })` binds metadata to the class.

### MikroRepository: each call works in its own EntityManager fork

Two terms used below:

- **The request's `EntityManager`** is the `EntityManager` the scope returns outside a transaction: the one `MikroConnectionScope` was built on. With `orm.em` and `RequestContext` (as nest-core wires it), that is the `EntityManager` `RequestContext` gives each request.
- **A fork** is a new `EntityManager` made with `em.fork()` from that one, with an empty identity map.

Every `MikroRepository` method that goes through MikroORM works in its own fork. `stream()` and `bulkInsert()` run through Kysely and use no fork. Inside `scope.transaction()` the fork keeps the transaction's context, so the call still runs in the transaction.

What a repository call loaded in a transaction can be garbage-collected as soon as your code drops the result (since 4.1). Before, the transaction kept every row a call had loaded until it ended, about 4 KB for a call that read one row. Results you keep still cost that memory, so process a large import in portions.

A failed write stays in its own fork, and no later flush sends it again. In 3.x all calls of a request shared one `EntityManager`, and the next write of the request could send a failed write again.

What this means for code that calls the repository:

- **Two calls never share related objects.** Two reads that reach the same related row return two different objects: `a.writer.unwrap() !== b.writer.unwrap()`, while `a.writer.id === b.writer.id`. Compare related entities by primary key. A change to an entity reached through a read result (a related entity, or an item of its collection) is not saved by any later repository write: the fork of that read is never flushed again.
- **A change made through the `EntityManager` is not saved by a repository write.** A write flushes only its own fork. Outside a transaction, a change to an entity loaded with `scope.getConnection().findOne(...)`, an `em.create(...)`, or a change to a `findPartial()` result stays unsaved. Inside `scope.transaction()`, MikroORM flushes the transaction's `EntityManager` at commit, as in 3.x: whatever is in it is saved then, after the repository writes. That covers an entity loaded through `scope.getConnection()` before or inside the transaction, and an `em.create(...)` made inside it.
- **Relation values are replaced by the call's own references.** When `insert`, `insertMany`, `updateOne` or `updateById` gets a saved entity, or a `ref()` to one, as a relation value, the repository puts a reference of its fork with only the primary key in its place. The mapper's `toEntity` receives that reference, so it cannot read other fields of the related entity. A change you made to the related entity is not saved by the write. A new related entity without a primary key is passed as it is, and MikroORM changes it: after a failed write it keeps an id and stays marked saved, so do not reuse it (see [Behaviour that did not change](#behaviour-that-did-not-change-worth-knowing)). `update()` by condition does not replace relation values.
- **Lazy loading keeps working after a transaction.** When a transaction ends, the forks of its calls are moved to the enclosing transaction, or out of any transaction when it was the outermost one. `Reference.load()`, `Collection.init()` and `wrap(entity).init()` on what a call returned work after the commit, after a nested transaction ends, and after a rollback. After a commit, the request's `EntityManager` holds no entities that repository calls loaded.
- **Subscribers get the call's fork as `args.em`.** Reads through `args.em` in `beforeCreate` and rows added in `onFlush` work inside and outside a transaction.
- **Calls outside a request work.** A repository built on `orm.em` can read and write outside `RequestContext` (for example, in a job), because each call works in its own fork. Nothing is left in the global `EntityManager`.

### Repository Hooks

`IRepositoryHooks<DomainEntity>` provides write lifecycle hooks that run before mapper transformation on all write paths (`insert`, `insertMany`, `updateOne`, `update`, `bulkInsert`). Both `MikroRepository` and `KnexRepository` accept hooks as an optional constructor parameter. Use this for cross-cutting concerns like audit columns, timestamps, or data enrichment.

```typescript
import { IRepositoryHooks } from '@cleverjs/toolkit'

const hooks: IRepositoryHooks<User> = {
  beforeInsert(data) {
    return { ...data, createdAt: new Date(), createdBy: getCurrentUserId() }
  },
  beforeUpdate(data) {
    return { ...data, modifiedAt: new Date(), modifiedBy: getCurrentUserId() }
  },
}

// Works with both repository implementations
const mikroRepo = new MikroRepository<UserEntity, User>(scope, mapper, {
  entityClass: UserEntity,
  conditionRegistry,
  hooks,
})
const knexRepo = new KnexRepository<UserDBEntity, User>(scope, mapper, {
  table: 'users',
  primary: ['email'],
  conditionRegistry,
  hooks,
})
```

Hooks are plain functions — testable in isolation without any ORM infrastructure:

```typescript
it('should stamp createdAt on insert', () => {
  const result = hooks.beforeInsert!({ name: 'Alice' } as User)
  expect(result.createdAt).toBeInstanceOf(Date)
})
```

**Using the repository in a service (ORM-agnostic):**

```typescript
class UserService {
  constructor(private readonly repo: IRepository<User>) {}

  async getActiveUsers(paginator: Paginator): Promise<User[]> {
    const condition = ConditionBuilder.create({ isActive: true }).build()
    return this.repo.findAll({ condition, paginator, sort: { name: 'asc' } })
  }
}
```

The service depends only on `IRepository<User>` — it doesn't know or care whether it's backed by Knex or MikroORM. Conditions, sort and select use domain field names (`isActive`, not `is_active`).

### Connection Scope (Transactions)

`IConnectionScope` provides transaction management via `AsyncLocalStorage`. Every repository call made inside the callback of `scope.transaction()` runs in that transaction. Nested calls automatically become savepoints. Services never need to pass transaction objects around.

```typescript
const scope = new KnexConnectionScope(db)

// Everything inside runs in a single transaction
await scope.transaction(async () => {
  await orderRepo.insert({ userId: 1, product: 'Widget', quantity: 2, status: 'pending' })
  await inventoryRepo.update(
    ConditionBuilder.create({ product: 'Widget' }).build(),
    { quantity: currentQuantity - 2 }
  )
  // If anything throws, both operations roll back
})

// Nested transactions become savepoints
await scope.transaction(async () => {
  await doOuterWork()
  await scope.transaction(async () => {
    await doInnerWork() // runs in a savepoint
  })
})
```

Isolation levels are supported:

```typescript
await scope.transaction(async () => { /* ... */ }, { isolationLevel: 'serializable' })
```

#### What `scope.transaction()` guarantees: rollback-only

A transaction becomes **rollback-only** when a repository call inside it fails with a database error, or when [`scope.lock()`](#take-a-named-lock-scopelock) or [`scope.stream()`](#stream-the-rows-of-a-complex-read) fails ([which errors](#which-errors-make-a-transaction-rollback-only)): from then on it cannot commit, only roll back. Each `scope.transaction()` call, nested ones included, is its own transaction for this purpose; a repository call affects the innermost one it runs in. This holds for `MikroConnectionScope` with `MikroRepository` and for `KnexConnectionScope` with `KnexRepository`, for every `IRepository` method, `stream()` and `bulkInsert()` included.

- **The callback throws.** The transaction rolls back, and `scope.transaction()` rethrows that error unchanged.
- **A repository call fails with a database error.** Its error reaches the caller unchanged, and the innermost transaction becomes rollback-only.
- **A later call in a rollback-only transaction sends nothing.** Every repository method throws `TransactionRolledBackError` at once. So do `scope.lock()` and a nested `scope.transaction()` opened in it. `stream()` throws when it is called, not when it is read. Calls that were already running (started together with `Promise.all`) are not stopped.
- **The callback caught the error and returned normally.** Nothing is committed. `scope.transaction()` throws `TransactionRolledBackError`, and its `cause` is the first error of the transaction. If the callback let a `TransactionRolledBackError` of a later call escape, the caller gets that error, with the same `cause`.

```typescript
import { TransactionRolledBackError } from '@cleverjs/toolkit'

try {
  await scope.transaction(async () => {
    await orderRepo.insert(order)
    await auditRepo.insert(entry).catch((error) => logger.warn(error)) // say this fails on a unique key
  })
} catch (error) {
  // Nothing was committed, not even the order.
  // error is a TransactionRolledBackError; error.cause is the unique-key error.
}
```

#### Which errors make a transaction rollback-only

- `MikroRepository`, every method except `stream()` and `bulkInsert()`: a MikroORM `DriverException`, the class MikroORM gives every database error.
- `KnexRepository`, every method except `stream()` and `bulkInsert()`: any error of a query the repository sent, including knex's own errors raised before the query is sent (for example `Undefined binding(s)`).
- `stream()` of both repositories, and `scope.stream()`: any error of the query. Not an error of the mapper that turns rows into domain objects.
- `bulkInsert()`, both repositories: any error once the rows are being sent. That includes an error of the input stream after its first row, a row with other fields than the first one, an error of a hook or the mapper on a later row, and an error of the strategy itself. An error before anything is sent does not count: the input stream failing on its first row, or a hook or mapper error on the first row.
- `scope.lock()`: any error, the refusal of the lock and wrong arguments included.
- Not the errors with which a repository method reports what it found, such as `Entity to update not found` from `updateOne()`: the database reported no error. So "update, else insert" keeps working inside a transaction.
- Not mapper and hook errors outside `bulkInsert()`, and not an error your own code throws and catches inside the callback.
- Not a call that the toolkit refuses with `ERR_STREAM_OPEN` or `ERR_BULK_INSERT_OPEN`, and not the `ERR_STREAM_IDLE` of a stream. So when the code catches such an error, for example with `Promise.allSettled`, the transaction commits without that call.

The `cause` of a `TransactionRolledBackError` is the error object the failed call threw. With MikroORM it is a `DriverException` for most methods. For `stream()` and `bulkInsert()`, and for every Knex method, it is the raw driver error. When the input stream or the bulk-insert strategy failed, it is their error. For `scope.lock()` it is a `LockNotGrantedError` when the lock was refused, and the raw driver error when the database failed for another reason. When SQL Server returns several errors for one statement, the `cause` is the first of them.

#### Survive an error: nest the step in its own `scope.transaction()`

To go on after a step fails, run that step in a nested `scope.transaction()` and catch the error outside it. The nested transaction is a savepoint: when it fails, only its own work is rolled back, and the outer transaction does not become rollback-only.

```typescript
await scope.transaction(async () => {
  await orderRepo.insert(order)
  try {
    await scope.transaction(() => auditRepo.insert(entry))
  } catch (error) {
    logger.warn(error) // only the audit row is rolled back
  }
  await stockRepo.update(condition, { reserved: true }) // runs; the order and the stock change commit
})
```

If the nested callback catches a database error itself and returns, the nested `scope.transaction()` throws `TransactionRolledBackError`, and again only the nested part is rolled back.

**SQL Server ends the whole transaction on some errors**, also with XACT_ABORT OFF: a deadlock (1205), a conversion error (245), and an error inside a T-SQL `TRY/CATCH` that makes the transaction uncommittable (3998). A savepoint cannot contain them. After a nested transaction fails on SQL Server, the scope asks `select @@trancount`. When it is 0, or the check itself fails, the outer transaction becomes rollback-only too, and its later calls send nothing. PostgreSQL contains these errors in the savepoint, so code that passes its tests on PostgreSQL can fail the whole transaction on SQL Server. Retry them as described in [Retry deadlocks and serialization failures](#retry-deadlocks-and-serialization-failures).

#### What rollback-only does not cover

- **Raw queries.** A query sent through `scope.getConnection()` (the transaction's `EntityManager` or `Knex`), `em.execute()`, `em.getKysely()` or a repository's protected `getKysely()` does not make the transaction rollback-only, and it is sent even when the transaction already is. For that code, let the error propagate or rethrow it.
- **Methods a service adds in a subclass** of `MikroRepository` or `KnexRepository`. Queries such a method sends itself are raw queries. Calls it makes to the inherited repository methods are covered.
- **A transaction the toolkit did not open**: a custom `IConnectionScope` that runs its own transaction (with `em.transactional()`, `em.begin()` or `knex.transaction()`) instead of calling `MikroConnectionScope` or `KnexConnectionScope`, or `orm.em.transactional()` called directly around `MikroRepository` calls. The repository calls run in such a transaction, `bulkInsert()` included, but the repository finds no transaction of the toolkit there. So nothing becomes rollback-only, an open `stream()` does not end with the transaction, and there is no SQL Server check after a failed nested transaction. A call beside a `bulkInsert()` is not refused either: on PostgreSQL it waits for the end of the `COPY`, and a call made by the source of the insert waits until the idle limit ends it. With MikroORM, the calls still get one fork each, but lazy loading on what a call returned does not work after such a transaction ends. `knex.transaction()` called directly is different: knex does not pass a transaction through the async context, so `KnexConnectionScope` returns the base `knex` and every `KnexRepository` call runs outside that transaction, as in 3.x. A scope that passes its transactions to `MikroConnectionScope.transaction()`, and whose `getConnection()` returns that scope's connection while inside one, gets everything this section describes.

#### Rules for code inside a transaction

**Let a database error propagate, or rethrow it.** A caught error does not let the transaction commit; it ends in `TransactionRolledBackError`. To go on after an error, [nest the step](#survive-an-error-nest-the-step-in-its-own-scopetransaction). The ESLint rule in [Migrating from 3.x to 4.0](#find-the-patterns-with-eslint) finds `try/catch` and `.catch()` in transaction callbacks.

**Do not call `commit()` or `rollback()` yourself** on what `scope.getConnection()` returns. The scope ends its transactions. To commit, let the callback return. To roll back, throw an error from it.

**Do not run repository calls or `scope.lock()` in parallel inside a transaction** (`Promise.all`, `Promise.allSettled`, `Promise.any`, `Promise.race` and the like). A transaction has one connection, so the calls gain nothing. With MikroORM on SQL Server they are also unsafe. When one call fails with an error that ends the transaction (1205, 245, 3998), a write queued behind it is committed outside the transaction, and the caller still gets an error: the database error, or `TransactionRolledBackError` when the code caught it. It is the same as in 3.1.1, and 4.x does not prevent it. `KnexConnectionScope` prevents it since 4.1, see [Knex on SQL Server](#knex-on-sql-server-calls-that-still-run-when-a-transaction-ends).

```typescript
// Not this
await scope.transaction(() => Promise.all([orderRepo.insert(a), orderRepo.insert(b)]))

// This
await scope.transaction(async () => {
  await orderRepo.insert(a)
  await orderRepo.insert(b)
})
```

**While a stream of a transaction is open, do nothing else in that transaction.** Read the stream to its end, for example into a file, or stop it. Until then every other call of the same transaction is refused at once with the code `ERR_STREAM_OPEN` (since 4.1). This holds for `repository.stream()` and for [`scope.stream()`](#stream-the-rows-of-a-complex-read):

```typescript
await scope.transaction(async () => {
  const total = await orderRepo.count(condition) // before the stream
  const orders = orderRepo.stream({ condition, sort: { id: 'asc' } })
  await pipeline(orders, toCsv(total), createWriteStream(path)) // no other call here
  await reportRepo.insert(report) // after the stream
})
```

- **Every kind of call is refused:** repository methods, `bulkInsert()` (also when it is given that very stream), `scope.lock()`, a second stream and a nested `scope.transaction()`. A stream of the outer transaction is refused too while a nested one is open.
- **A stream is open from the call that makes it**, also when nobody has read it yet, or when it turns out to be empty. The first call after its end, `break` or `destroy()` works again.
- **To stop early, stop the stream of the toolkit itself.** After `break` on something built on it, such as `pipeline(rows, transform, callback)` or `rows.map()`, Node.js ends the stream behind it a moment later, so the next call can still be refused. Call `rows.destroy()` first.
- **A refused call sends nothing, and the transaction can go on.** One case is different: a call that was already running when the stream was asked for, for example a large `insertMany()` that you did not await. When it has already written something and its next statement is refused, the transaction rolls back.
- **To change something for each row,** read the rows into an array first, or by [parts](#read-a-very-large-result) when there are many. Often one `UPDATE … FROM` or `INSERT … SELECT` does it without any stream.
- **Raw queries are refused only with Knex on SQL Server.** Look at `error.code` there, because knex puts the SQL text before the message. Elsewhere the toolkit does not see a raw query, or a nested transaction that you open with knex or MikroORM itself. It runs between the rows. If it fails on PostgreSQL, the whole transaction is lost, also when you catch the error.
- **A stream that is stopped early ends its query**, with `break`, `destroy()` or an error of the reader. The next call and the commit wait only for that. The one exception is `knex.raw()` on SQL Server: it may write, so it is read to its end, unless the callback throws. An error in rows that were already read ahead still makes the transaction rollback-only.
- **A stream ends with the callback.** A consumer that still reads it afterwards gets an error. A `scope.stream()` that nobody awaited, and that has not begun when the callback returns, is refused, and the transaction rolls back.

On other databases than PostgreSQL and SQL Server, `repository.stream()` still uses the stream of the library. Other calls are refused there too, but an early stop in a transaction reads the other rows.

#### Read and write at the same time: choose the connection yourself

A transaction has one connection, and it does one thing at a time. While a stream reads on it, nothing can be written there. While `bulkInsert()` loads rows on it, nothing can be read there. The load holds the connection until its last row (`COPY` on PostgreSQL, `BulkLoad` on SQL Server).

So every other call of the transaction is refused with the code `ERR_BULK_INSERT_OPEN` while a `bulkInsert()` runs, from its call until it has ended (since 4.1). This holds for both repositories on every database, also where the rows go in batches. So code that works on one database works on the others. The rule includes every repository call, lock, stream and nested transaction that its source asks for, also before the first row. If you catch the error of a parallel call, the transaction goes on and commits without that call. Without the error, the insert would wait for a row and the row for the connection, with all locks held: on PostgreSQL for ever, on SQL Server until the request timeout. An error at the first run is easier to find than a service that hangs. This is the usual way to meet it:

```typescript
// Wrong: the source asks the same transaction for each row, and the insert is waiting for that row
async function* prices() {
  for await (const row of fileRows) {
    const country = await countryRepo.findById(row.countryId)
    yield { ...row, currency: country?.currency }
  }
}
await scope.transaction(() => priceRepo.bulkInsert(Readable.from(prices())))
```

**Make the source inside the call of `bulkInsert()`, and let it ask the database for nothing.** The toolkit cannot refuse everything: a raw query through `scope.getConnection()`, a transform that was already reading before the call, or a source that belongs to an outer or a nested transaction can still make the insert and its source wait for each other. That ends with the limit below.

**The insert fails when the source gives no row for 5 minutes**, with the code `ERR_STREAM_IDLE`. The wait for the first row counts too. Time in which the database is slow does not. Set another limit with `bulkInsert(rows, { idleMs })`, for example when the source waits for a slow service. Both repositories take this option, `IRepository` does not have it. Outside a transaction, `COPY` and `BulkLoad` also hold one connection to the last row. It comes from the pool, so a source that asks the same pool for something needs a second one.

**On SQL Server the driver usually ends the load earlier.** Its request timeout counts the whole load after the first row, also the time in which the source rests. It is 15 seconds by default with Knex, and 60 seconds with MikroORM. The error then has the code `ETIMEOUT`. For a slow source or a long load, set the timeout of the strategy too: `bulkInsertStrategy: new MssqlBulkInsertStrategy({ timeout: 0 })` in the configuration of the repository, or `new MssqlBulkLoadBulkInsertStrategy({ timeout: 0 })` with MikroORM. `idleMs` still ends a source that has stopped. But a load that waits for a lock of another session then has no limit.

**In a transaction, let the error of a stopped insert leave the callback.** When you catch it, the transaction rolls back only if rows had already been sent. If not even the first row came, it can still commit, without the rows. Outside a transaction, a strategy that inserts in batches (`FallbackBulkInsertStrategy`, `KyselyChunkedBulkInsertStrategy`) keeps the batches it has already sent.

A `stream()` of the toolkit used as the source has its own limit, for the time in which nobody takes a row. When the insert itself has to wait longer than that, for example for a lock, the stream ends it with `ERR_STREAM_IDLE`. Raise `idleMs` on the stream then.

**A small lookup: read it before the insert.**

```typescript
await scope.transaction(async () => {
  const currencies = new Map((await countryRepo.findAll()).map(({ id, currency }) => [id, currency]))
  async function* prices() {
    for await (const row of fileRows) yield { ...row, currency: currencies.get(row.countryId) }
  }
  await priceRepo.bulkInsert(Readable.from(prices()))
})
```

**Many rows: open the stream before the transaction.** Then it reads on a connection of its own, and the transaction writes on another:

```typescript
import { pipeline, Transform } from 'node:stream'

const rows = await scope.stream(query) // the first connection
try {
  await scope.transaction(async () => { // the second connection
    await headerRepo.insert(header)
    const toNote = new Transform({ objectMode: true, transform: (row, _encoding, done) => done(null, { text: row.name }) })
    await noteRepo.bulkInsert(pipeline(rows, toNote, () => undefined))
  })
} finally {
  rows.destroy() // when the transaction failed before the insert, the stream gives its connection back at once
}
```

- **The stream does not see what the transaction has written**, because nothing of it is committed yet. Stream only rows that the transaction does not change. On SQL Server, reading rows that it has changed can also wait for its locks, and the transaction waits for the stream.
- **It takes two connections of the pool.** With a pool of one, or when all connections are taken, the second call waits for a connection until the pool gives up: 60 seconds by default with Knex (`KnexTimeoutError`), 30 seconds with MikroORM on SQL Server. MikroORM on PostgreSQL has no such limit by default. There the stream fails with `ERR_STREAM_IDLE` after its idle limit. The transaction saves nothing. A `bulkInsert(repository.stream())` outside a transaction needs two connections as well.

**Everything is in the database already: use one statement,** `INSERT … SELECT` or `UPDATE … FROM`. The rows then never travel to Node.js.

**The toolkit does not take a second connection by itself.** It knows when the connection is busy, but a query on another connection would quietly return data without the changes of the transaction. It could wait for a lock that this very transaction holds, and no database can detect that. And under load, transactions that each need a second connection can use up the pool and wait for each other. So the code has to say it.

#### Knex on SQL Server: calls that still run when a transaction ends

Await every call you make in a transaction. This section says what happens to the calls you did not await, or started in parallel.

Since 4.1 `KnexConnectionScope` sends the calls of a transaction only on the connection of that transaction, one after another, raw queries through `scope.getConnection()` included. Only `bulkInsert()` does not wait its turn: it fails when another call runs. Knex itself keeps one waiting list for all SQL Server connections of the process ([knex issue 6589](https://github.com/knex/knex/issues/6589)). Before 4.1, a call that waited there could run on another connection, and its row stayed after the transaction had rolled back.

- **The callback returns.** The scope waits for the statements that already run or wait, and commits them. If one of a repository fails, the transaction rolls back. The scope does not wait for the rest of a call that sends several statements. That rest is refused with `This transaction has ended, so this call was not sent`. After such an `updateOne()` or `updateById()` the transaction rolls back, but it can commit without some or all rows of a large `insertMany()`. A raw knex stream that is still open is cancelled. With XACT_ABORT ON, cancelling ends the transaction, so the commit then fails.
- **The callback throws.** The running call is cancelled, and the waiting ones are not sent. Their promises reject. When nobody handles such a rejection, Node.js ends the process by default.
- **A nested transaction fails.** A call of the outer transaction that runs at that moment is cancelled too. An outer call that has already finished while the nested transaction was open is rolled back with it, although it reported success. So do not run outer calls in parallel with a nested transaction.
- **The connection is closed, or SQL Server has ended the transaction.** A later call is not sent, and the transaction rolls back. The call rejects with a text that ends in `so this call was not sent`, or, after a failed repository call, with [`TransactionRolledBackError`](#what-scopetransaction-guarantees-rollback-only).
- **SQL Server does not answer the cancel for 15 seconds.** The scope closes the connection, and the pool opens a new one.

Open a nested transaction with `scope.transaction()`, not with `scope.getConnection().transaction()`. In a savepoint that knex opened itself, a call that waits behind a failed one is not rolled back with it, and the outer transaction saves it.

The scope replaces some internal methods of knex's transaction client for this. With a knex version that does not have them, `scope.transaction()` fails with an error that says so.

#### Retry deadlocks and serialization failures

Retry a deadlock or a serialization failure by running the **outermost** transaction again, never a nested one: on SQL Server the error has already ended the whole transaction. [`isDeadlock(error)`](#recognise-a-database-error) recognises all of these errors. An `instanceof DeadlockException` check is not enough: a `40001` raised at COMMIT reaches the caller as pg's raw `DatabaseError`, not as MikroORM's `DeadlockException`.

```typescript
import { IConnectionScope, isDeadlock } from '@cleverjs/toolkit'

async function transactionWithRetry<T>(scope: IConnectionScope, work: () => Promise<T>, attempts = 3): Promise<T> {
  if (scope.isInTransaction()) {
    throw new Error('transactionWithRetry must start the outermost transaction')
  }
  for (let attempt = 1; ; attempt++) {
    try {
      return await scope.transaction(work)
    } catch (error) {
      if (attempt >= attempts || !isDeadlock(error)) {
        throw error
      }
    }
  }
}
```

`work` runs again from the start on each attempt. Build the data it writes inside `work`, and do not reuse objects a failed attempt passed to a repository: with MikroORM, a new related entity keeps the id the failed attempt gave it.

#### Take a named lock: `scope.lock()`

Some writes read first, decide, and then write, for example "do not remove the last owner". Two such requests at the same moment can both read the old state and both write, and a unique index often cannot prevent it. `lock()` makes the second request wait until the transaction of the first one has ended.

```typescript
await scope.transaction(async () => {
  await scope.lock(`team_owners:${teamId}`, { waitMs: 5000 })
  const owners = await ownerRepo.count(condition) // read after the lock
  if (owners > 1) await ownerRepo.deleteById(ownerId)
})
```

`MikroConnectionScope` and `KnexConnectionScope` both have it, on PostgreSQL (`pg_advisory_xact_lock`) and SQL Server (`sp_getapplock`). On any other database it throws an error. The database releases the lock when the outermost transaction commits or rolls back, or when the nested transaction that took it rolls back. There is no `unlock()`. Outside `scope.transaction()` it throws, also inside a bare `em.transactional()` or `knex.transaction()`.

- **`waitMs`** is required: how long a request may wait is the service's decision. `0` means do not wait.
- **`mode`** is `'exclusive'` by default. Any number of transactions can hold a `'shared'` lock at once, while an exclusive one waits for all of them. Use it for readers that need a writer to stay out. Do not take a lock as shared and then as exclusive in one transaction: two transactions that do this deadlock.
- **The name** is 1 to 255 characters long. It is one name for the whole database, so start it with what it protects. Names are compared exactly, case and spaces included. It is sent as a bound parameter, not inside the SQL text. The name can still reach a log when the service logs the whole `LockNotGrantedError` (the field `lockName`), or when PostgreSQL is set to log slow statements with their parameters. So prefer an id to an e-mail in the name. With MikroORM, the statements of `lock()` do not appear in its query log (`debug`).

**When the lock is not granted**, `lock()` throws `LockNotGrantedError`, with the name in `lockName` and a `reason`: `'timeout'` (the lock is still busy after `waitMs`) or `'deadlock'` (SQL Server only; PostgreSQL raises its usual `40P01`). Other database errors reach the caller unchanged.

**Any error of `lock()` inside a transaction makes that transaction rollback-only**, wrong arguments included, so code that catches the error cannot commit without the lock. Catch it outside the transaction. To try again, or to go on without the lock, take it in a nested `scope.transaction()`: the lock stays held after the nested one commits.

```typescript
import { LockNotGrantedError } from '@cleverjs/toolkit'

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

Rules:

- **Take the lock before the first read of what it protects.** What was read earlier can be out of date.
- **On PostgreSQL, use `read committed`** (the default). In `repeatable read` and `serializable` a read after the wait does not see what the previous holder committed, so `lock()` throws there. SQL Server does see it, and all levels are allowed.
- **Take several locks in one fixed order**, for example sorted by name, and one after another, not with `Promise.all`. In opposite orders two transactions deadlock.
- **Every writer must take the same lock.** It does not stop code that does not ask for it.
- **Keep `waitMs` shorter than the timeout of a query.** On SQL Server that is the driver's request timeout (by default 15 seconds with Knex, 60 seconds with MikroORM), on PostgreSQL `statement_timeout`, if the service sets it. Otherwise the wait ends with a driver or database error (`57014` on PostgreSQL) instead of `LockNotGrantedError`.
- **Moving from a hand-written lock can change its key.** On PostgreSQL the key is `hashtextextended(name, 0)`. A version of the service that uses `hashtext` or a number does not wait for the new one, so while both run during a deployment nothing protects the data. Deploy at a quiet moment, or take both locks for one release. On SQL Server the lock is the same if the name is the same and it is taken in the same database.

To use the lock in a class, type its scope as `IConnectionScope & ITransactionLock`. `lock()` is not part of `IConnectionScope`, so a custom scope keeps compiling without it. A custom scope that wants it passes the call to the `MikroConnectionScope` or `KnexConnectionScope` that opened the transaction.

#### Do external side effects after the transaction

Send HTTP requests, e-mails and queue messages after `scope.transaction()` has resolved, not inside the callback. A rollback cannot take them back, and a transaction can still end in `TransactionRolledBackError` or be run again by a retry. The toolkit has no after-commit hook.

```typescript
const order = await scope.transaction(async () => {
  const created = await orderRepo.insert(data)
  await stockRepo.update(condition, { reserved: true })
  return created
})
await mailer.sendOrderConfirmation(order) // only after the commit
```

#### SQL Server: keep XACT_ABORT OFF, and set session options in the driver options

**Keep XACT_ABORT OFF**, which is what tedious sends at login unless `abortTransactionOnError` is set. With XACT_ABORT ON, every run-time error ends the whole transaction, so a nested `scope.transaction()` can no longer contain an error, and the pattern in [Survive an error](#survive-an-error-nest-the-step-in-its-own-scopetransaction) stops working.

**Set session options through the driver options** (`driverOptions` with MikroORM), **not with a `SET` query.** tedious sends every request through `sp_executesql`, so a `SET` sent as its own query lasts only for that request: after `em.execute('set xact_abort on')`, the next query still runs with XACT_ABORT OFF.

### Recognise a database error

A service often has to turn "this name already exists" into a clear answer to the user. PostgreSQL and SQL Server report such an error in different fields, and MikroORM, Knex and Kysely wrap it differently. Three functions hide the difference:

| Function | PostgreSQL `code` | SQL Server `number` |
|---|---|---|
| `isUniqueViolation(error, constraint?)` | `23505` | `2601`, `2627` |
| `isForeignKeyViolation(error, constraint?)` | `23503`, `23001` | `547`, except for a CHECK constraint |
| `isDeadlock(error)` | `40P01`, and `40001` (serialization failure) | `1205`, and a `LockNotGrantedError` with `reason: 'deadlock'` |

```typescript
import { isUniqueViolation } from '@cleverjs/toolkit'

try {
  await scope.transaction(() => teamRepo.insert(team))
} catch (error) {
  if (isUniqueViolation(error, 'teams_name_unique')) throw new ConflictException('This name is taken')
  throw error
}
```

- **`constraint`** is the name of the constraint or unique index, without the schema. Leave it out to match any. SQL Server gives the name only in the text of its message, so there it was checked with English messages; in some server languages the name is not found and the function returns `false`.
- **They look inside** `TransactionRolledBackError`, `LockNotGrantedError`, arrays and `AggregateError`, but not inside the `cause` of any other error. A business error of your service that carries the database error as its `cause` is already an answer, not a database error.
- **On any other database, and for any other value, they return `false`** and never throw, so rethrow the error in that case, as above.

### Complex reads

`IRepository` is for conditions on one table. For joins, grouping and window functions, write the query in Kysely (MikroORM) or Knex, in a class of its own that takes the scope.

```typescript
import { AdapterType, Condition, ConditionAdapterRegistry, KyselyConditionApplier } from '@cleverjs/condition-builder'
import { IConnectionScope, ITransactionLock } from '@cleverjs/toolkit'
import { MikroConnectionScope } from '@cleverjs/toolkit/mikro'
import { EntityManager } from '@mikro-orm/postgresql' // or '@mikro-orm/mssql', not '@mikro-orm/core'

interface IDatabase {
  orders: { id: number; customer_id: number; amount: number }
  customers: { id: number; name: string }
}

export class OrderTotalsReader {
  public constructor(
    private readonly scope: IConnectionScope<EntityManager>,
    private readonly conditions: ConditionAdapterRegistry
  ) {}

  public async find(condition: Condition) {
    return this.filtered(condition).selectAll().orderBy('name').execute()
  }

  private filtered(condition: Condition) {
    const kysely = this.scope.getConnection().getKysely<IDatabase>()
    const totals = kysely
      .selectFrom('orders')
      .innerJoin('customers', 'customers.id', 'orders.customer_id')
      .select(['customers.name', (eb) => eb.fn.sum('orders.amount').as('total')])
      .groupBy('customers.name')
      .as('totals')

    const filter = this.conditions.getSerializer<KyselyConditionApplier>(AdapterType.KYSELY).serialize(condition)
    return filter(kysely.selectFrom(totals))
  }
}

const scope = new MikroConnectionScope(orm.em) as unknown as IConnectionScope<EntityManager> & ITransactionLock
const reader = new OrderTotalsReader(scope, conditionRegistry)
```

- **The query runs in the open transaction** of the scope, together with the repositories, because the connection comes from `scope.getConnection()` on each call. Do not keep the Kysely instance in a field.
- **`EntityManager` comes from the driver package.** The one from `@mikro-orm/core` has no typed `getKysely()`. `MikroConnectionScope` is typed with the core one, so it needs one cast, where the scope is created.
- **The user's filter stays a `Condition`.** Register `KyselyConditionAdapter` in the registry. The columns of the filter are the columns of the subquery, here `name` and `total`.
- **The class is not a repository**, so it offers no `insert` or `delete` by accident.
- **An error of such a query does not make the transaction rollback-only** (see [What rollback-only does not cover](#what-rollback-only-does-not-cover)). Inside a transaction, do not catch it. An error of [`scope.stream()`](#stream-the-rows-of-a-complex-read) does.

With `KnexConnectionScope`, `scope.getConnection()` is the `Knex` instance or the open transaction. Build the query on it and use `AdapterType.KNEX` for the filter.

#### One page of a complex read

For one table, `findAll({ paginator })` and `listWithPagination` do the paging. For a query of your own, count the rows and read the page from the same filtered query. This method goes into the `OrderTotalsReader` above, with `Paginator` imported from `@cleverjs/toolkit`:

```typescript
public async findPage(condition: Condition, paginator: Paginator) {
  const query = this.filtered(condition)
  if (!paginator.isSkipTotal()) {
    const { count } = await query.select((eb) => eb.fn.countAll().as('count')).executeTakeFirstOrThrow()
    paginator.setTotal(Number(count)) // PostgreSQL returns the count as a string
  }
  return query.selectAll().orderBy('name').limit(paginator.getLimit()).offset(paginator.getOffset()).execute()
}
```

- **SQL Server has no `LIMIT`.** End the query there with `.orderBy('name').offset(paginator.getOffset()).fetch(paginator.getLimit())`.
- **Sort by something unique**, or add the key as the last sort column. Rows with equal sort values have no fixed order, so a row can appear on two pages or on none.
- **Run the two queries one after another**, as here, when the method can be called inside a transaction. Outside one, `Promise.all` is fine.

#### Stream the rows of a complex read

`scope.stream(query)` gives the rows of one query one by one, so a large result never sits in memory as a whole. Both scopes have it since 4.1, on PostgreSQL and SQL Server. `MikroConnectionScope` takes a Kysely select or a raw `` sql`…` `` query, `KnexConnectionScope` a Knex select or `knex.raw()`. Do not run or await the query yourself.

**One query needs no transaction**, for example the export of a list. The service returns the stream, and the controller knows nothing of the database:

```typescript
// in the reader; add `& Pick<MikroConnectionScope, 'stream'>` to the type of its scope and to the cast that creates the scope
public export(condition: Condition) {
  return this.scope.stream(this.filtered(condition).selectAll().orderBy('name'))
}

// in the controller (NestJS), with pipeline and Transform from 'stream'
const rows = await reader.export(condition)
const toCsv = new Transform({ writableObjectMode: true, transform: (row, _encoding, done) => done(null, `${row.name};${row.total}\n`) })
return new StreamableFile(pipeline(rows, toCsv, () => undefined))
```

- **The call resolves when the first row is there**, or when the result is empty. An error of the query before that rejects the call, so it can still become an HTTP 400 or 503. An error after that destroys the stream, and the client gets a broken answer, not one that looks whole.
- **Do not use `StreamableFile` with NestJS 11 on Express.** There a stream that fails midway gives an answer that looks whole, and a client that leaves does not stop the stream. Take the response with `@Res()` and write `pipeline(rows, toCsv, response, () => undefined)`. NestJS on Fastify, 11 and 12, does both right.
- **The stream holds one connection of the pool** until it ends, fails or is stopped. The connection then goes back by itself. Many slow clients at once can take the whole pool, so limit the size of an export or the number of exports at a time.
- **When nobody takes a row for 5 minutes, the stream fails** with the code `ERR_STREAM_IDLE` and gives the connection back. Set another limit with `scope.stream(query, { idleMs })`.
- **Read it with `for await` or `pipeline()`.** With `.pipe()` or a bare `on('data')`, your code does not learn that the stream failed.

**A report whose parts must agree**, for example a total and the rows it counts, needs a transaction. Collect the report in a file, and send the file after the transaction:

```typescript
await scope.transaction(
  async () => {
    const total = await orderRepo.count(condition)
    const rows = await scope.stream(query)
    await pipeline(rows, toCsv(total), createWriteStream(path)) // pipeline from 'stream/promises'
  },
  { isolationLevel: 'repeatable read' }
)
return createReadStream(path)
```

- **Ask for everything else before the stream or after it.** While it is open, the transaction [refuses every other call](#rules-for-code-inside-a-transaction).
- **Do not send the HTTP answer inside the transaction.** The client's download speed would decide how long the transaction stays open. The stream ends with the callback, so it cannot be returned from it either.
- **Remove the file afterwards**, also when something fails. A small report can be collected in memory instead.
- **On SQL Server, use `serializable`.** `repeatable read` is no snapshot there. Writers wait until the report is written.

What to know about the query:

- **It must be one select, and it must not write.** With `knex.raw()` on SQL Server, a query that writes is cancelled when its stream is stopped outside a transaction. Its changes are then undone, and no error says so. On PostgreSQL, the rows of a second statement in a raw query can be lost without an error.
- **MikroORM on SQL Server reads through a server cursor**, and that refuses a second statement, `for json`, `for xml`, `select … into` and `declare`, and more than 2,094 parameters. A result column named `ROWSTAT` is lost without an error.
- **Result plugins of Kysely are not applied** when they were added to the query itself, with `.withPlugin()` or `em.getKysely({ columnNamingStrategy })`. The rows have the names and values of the database.
- **`.timeout()` and `.options()` of a Knex query are ignored.** The time until the first row counts against the request timeout of the driver.
- **One query shows one moment on PostgreSQL.** On SQL Server it does so with Knex and READ_COMMITTED_SNAPSHOT ON, or in a `serializable` transaction. Otherwise a stream can show changes made after it began.
- **Knex on SQL Server with READ_COMMITTED_SNAPSHOT OFF:** while the reader rests, SQL Server keeps some rows locked, and a writer of these rows waits. Turn the setting on, choose a shorter `idleMs`, or write the rows to a file first when the client is slow.
- **On PostgreSQL, the session is `idle in transaction` between two reads.** If the server sets `idle_in_transaction_session_timeout`, it can end a slow stream.

`repository.stream(payload, { idleMs })` reads in the same way. It returns the stream at once, so every error of the query comes while you read. Its rows have the domain names, and the values as the driver gives them. With MikroORM, a relation is its key, and a time on PostgreSQL is a text.

#### Read a very large result

A stream keeps its connection until the last row is taken, and after a break it starts again from the first row. For a short read that is right. For a long one, choose by what you need:

| Use | When |
|---|---|
| `repository.stream()` or `scope.stream()` | reading and writing the rows takes up to about a minute |
| Parts by the last key | it takes longer, it must go on after a restart, or a client asks for part after part over HTTP |
| A copy of the result: a file, or a table of its own | all rows must show one moment, or a slow client downloads everything |

**Parts by the last key.** Read a limited number of rows sorted by a unique key, then ask for the rows after the last key you have. Nothing is kept between two parts: no connection, no transaction, no cursor. Any instance of the service can go on from the last key.

```typescript
import { ConditionBuilder } from '@cleverjs/condition-builder'
import { IRepository, Paginator } from '@cleverjs/toolkit'

const PART = 10_000

async function* allOrders(orders: IRepository<IOrder, 'id'>): AsyncGenerator<IOrder> {
  let last: IOrder | undefined
  for (;;) {
    const part: IOrder[] = await orders.findAll({
      condition: last && ConditionBuilder.create({ id: { $gt: last.id } }).build(),
      sort: { id: 'asc' },
      paginator: new Paginator({ perPage: PART }),
    })
    yield* part
    if (part.length < PART) return
    last = part.at(-1)
  }
}
```

- **The parts do not show one moment.** Rows can change between two parts. With a key that never changes, every row that exists the whole time comes exactly once. With a sort by a value that changes, a row can be missed or come twice.
- **The key must be unique.** Usually it is the primary key; for a report it is the columns of its `GROUP BY`. For another sort, add the primary key as the last column and compare all columns of the sort. If no set of columns is unique, use a stream or a copy with row numbers.
- **Do not use `OFFSET` for this.** Each part reads all rows before it again, and one deleted row makes it skip another.
- **Call it outside a transaction**, or the connection stays taken for the whole read.
- **When the key goes to a client,** check what comes back, and apply the filter and the access rights again on each request.

These keys lose rows without an error:

- **A time as a JavaScript `Date`.** It has milliseconds, the column often has more. Take the value as text from the database.
- **`NULL` in a sort column.** `>` never matches it. Sort nulls last, and write a second condition for them.
- **`varchar` on SQL Server.** The driver sends text as `nvarchar`, which can sort in another order, for example with hyphens. Write `cast(? as varchar(n))` with the length of the column. It also lets SQL Server use the index.

**A copy of the result.** Read everything in one statement into a file, or into a table with a row number, and give it out from there. Remove the copy later, also after a crash. If several queries must show the same moment, run them in one `scope.transaction()`: `repeatable read` on PostgreSQL. On SQL Server that level is no snapshot and locks what it has read; use `serializable` for a short read.

### Bulk Insert Strategies

The toolkit has **two parallel families** of bulk insert strategies — one for each repository — because MikroORM v7 dropped Knex in favor of Kysely. Both repositories call `bulkInsert()` on the `IRepository` interface; what differs is how they reach the database driver underneath.

```typescript
import { PassThrough } from 'stream'

const stream = new PassThrough({ objectMode: true })
for (const item of largeDataset) stream.write(item)
stream.end()

const rowCount = await repository.bulkInsert(stream)
```

**The rows are ready: the hook and the mapper prepare them, and `bulkInsert()` only writes them, fast.** It is a way to load many rows, not to save entities:

- **It does not run `beforeCreate`, `onCreate`, defaults or custom types of MikroORM entities.** The `beforeInsert` hook of the repository runs for each row, in the context of the call, so it can read an `AsyncLocalStorage` store. Fields such as `createdBy` belong there. A custom type that encrypts or hashes a field does not run either, so the value is stored as you gave it, without an error, as in 4.0. For such a field, encrypt in the mapper or the hook instead of in a type, or use `insertMany()`.
- **It fills one table.** For a relation, insert the parents first and give their keys: `{ user: 1, name: 'admin' }`. Do not give a related object, also not one that you have loaded: the insert fails, or, when the key is a text, can store the object as JSON in the key column.
- **Give a field one type in all rows.** When a batch on SQL Server has the number `1` and the text `'007'` in one field, the server stores `7`.
- **A field that no row has gets the default of the database.** So does `undefined`, and with MikroORM an autoincrement key with `null`. Any other `null` is stored as `NULL`.
- **A `Date`, a `Buffer`, a `bigint`, an array and an object for a JSON column** are written in the form the database takes. `MikroRepository` stores a `Date` as `insert()` does. The exception is `FallbackBulkInsertStrategy` of Knex: it gives the values to Knex as they are, so turn an array for a JSON column into a text with `JSON.stringify()` yourself.

What the database refuses is an error of the database, and it reaches you. Only for a text that is too long for its column, `BulkLoad` gives an error that names the column, and puts the error 4815 of the server on its `cause`.

**All rows of one `bulkInsert()` must have the same fields** (since 4.1). The first row decides. A later row with a field too many or too few ends the insert with the code `ERR_BULK_INSERT_FIELDS`, and the message names the row and the field:

```typescript
await repository.bulkInsert(Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor' }]))
// Row 2 of bulkInsert() has no field "city", which the first row has.
// Give every row the same fields, with null where there is no value.

await repository.bulkInsert(Readable.from([{ name: 'Ana', city: 'Bled' }, { name: 'Bor', city: null }])) // saves both
```

- **The field counts, not its value.** `{ name: 'Bor', city: undefined }` has the field `city`. The order of the fields does not matter.
- **The rows are compared after the `beforeInsert` hook and the mapper.** So a hook can give all rows the same fields. The message names a field as the mapper returns it. A mapper that returns nothing for a row ends the insert too.
- **In one `bulkInsert()` some rows can have `undefined` and others a value.** `BulkLoad` cannot do that: it loads a column for all rows or for none. So for a column with a default it takes `undefined` in every row, and refuses a mix. If you want it to write the default for `null` and `undefined`, set `bulkOptions: { keepNulls: false }` in the options of the strategy. On SQLite with `useNullAsDefault`, `undefined` is stored as `NULL`, as with `insert()`.
- **A schema `inspector` of your own** for `BulkLoad` should say `hasDefault` for each column. A column without it is treated as one that has a default.
- **A field that the table does not have** makes an insert with `KnexRepository` fail at the first row. `MikroRepository` ignores a field that the entity does not have, as `insert()` does.

When `bulkInsert()` fails, it destroys the stream you passed, so a stream that reads from another database gives its connection back. If you build that stream from others, join them with `pipeline()` from `stream`. After `source.pipe(stream)`, only `stream` is destroyed, and `source` stays open. On SQL Server, take the rows from `KnexRepository.stream()`, not from a raw `knex(...).stream()`: when a raw one is destroyed, knex gives its connection back while rows still arrive, and the next query can hang.

#### KnexRepository — `resolveBulkInsertStrategy(knex)`

Reads the dialect from `knex.client.config.client`:

| Dialect | Strategy | Mechanism |
|---|---|---|
| `pg` / `postgresql` | `PostgresBulkInsertStrategy` | `COPY ... FROM STDIN` |
| `mssql` / `tedious` | `MssqlBulkInsertStrategy` | TDS `BulkLoad` (BCP); schema auto-discovered |
| anything else | `FallbackBulkInsertStrategy` | Batched `INSERT` (default batch 1000, lowered to [what the database takes](#how-many-rows-one-insert-takes)) |

`KnexRepository.bulkInsert()` resolves automatically; override via `IKnexRepositoryConfig.bulkInsertStrategy`. The strategies acquire the raw `pg.Client` / `tedious.Connection` directly from `knex.client.acquireConnection()`.

#### Transaction semantics (Knex side)

Inside `scope.transaction()`, knex hands the strategy the transaction's **pinned** connection (its `acquireConnection()` returns that single connection; `releaseConnection()` is a no-op). The `COPY` / `BulkLoad` therefore runs on the transaction's own session and is **committed or rolled back atomically** with the rest of the transaction — there is no separate auto-committing connection. This makes "snapshot header + bulk rows in one atomic unit" a pure-toolkit operation:

```ts
await scope.transaction(async () => {
  await headerRepo.insert(snapshotHeader)  // normal INSERT on the trx connection
  await rowRepo.bulkInsert(rowStream)      // COPY / BulkLoad on the SAME trx connection
})                                         // both commit together; an error that leaves the callback → both roll back
```

An error of `bulkInsert()` after its rows started to be sent (the input stream failing after its first row, a hook or mapper error on a later row, a strategy error) makes the transaction rollback-only: if the code catches it, the transaction ends in `TransactionRolledBackError`, and none of its rows are committed. An error before anything is sent (the input stream failing on its first row, a hook or mapper error on the first row) does not: if the code catches that one, the header above is committed without rows. Let `bulkInsert()` errors leave the callback when the header must not be saved alone. See [Which errors make a transaction rollback-only](#which-errors-make-a-transaction-rollback-only).

> **Caveat — one connection per transaction.** A transaction pins a single connection, so do **not** run `bulkInsert()` concurrently with other repository calls in the same `scope.transaction()` (e.g. inside `Promise.all([...])`) — the call that comes after the insert is refused with `ERR_BULK_INSERT_OPEN`, and an insert that comes after another running call waits on PostgreSQL and can fail on SQL Server. Await each operation in sequence. This is one case of the rule [no parallel repository calls inside a transaction](#rules-for-code-inside-a-transaction).
>
> **MSSQL error handling.** When a `BulkLoad` fails *outside* a transaction, the strategy marks the (possibly wire-desynced) tedious connection as broken and closes it, so the pool replaces it and the next call works. Knex logs one warning about it: `Connection Error: closed after a failed bulk insert`. *Inside* a transaction it leaves the connection open and lets the transaction's rollback clean up — closing it would break knex's own rollback. With MikroORM the connection stays open in both cases, and works afterwards. Everywhere, `bulkInsert()` rejects only when the server has ended the load, because a rollback sent earlier is refused. If the server does not answer for 15 seconds (or for the strategy's `timeout`, when that is longer), the strategy closes the connection. `scope.transaction()` still rejects with the error of your callback. When the driver refuses a value, the error says why: `Column "price": Invalid number.` It leaves the value out, because errors end up in logs. SQL Server's own errors reach you unchanged, and the one for a duplicate key (2601, 2627) shows the key. With Knex, a text that is too long is the server's error 4815, which gives the position of the column; its `number` is on the error's `cause`. With MikroORM, SQL Server converts the values, so more errors come from the server, and **their messages can show the value**: 245 for a text that is no number, 2628 for a text that is too long (above 4,000 characters it is 4815, as with Knex). The `number` of 245 and 2628 is on the error itself. Before 4.1, a load that failed on its input stream, a hook or the mapper left the transaction open with its locks, and the next call could run inside it.
>
> **Stream error semantics.** If the source stream errors mid-flow, or a row fails serialization (e.g. a circular reference in a JSON column), `bulkInsert()` rejects with that error and the acquired connection is released, and no unhandled `'error'` event escapes. A source that stops giving rows without an error ends with the [idle limit](#read-and-write-at-the-same-time-choose-the-connection-yourself), or earlier on SQL Server with the request timeout. Postgres `COPY` aborts atomically (no partial rows).
>
#### What `COPY` and `BulkLoad` do not do

- **`BulkLoad` runs no `INSERT` trigger, and checks no foreign key and no `CHECK` constraint.** So it can store a row that `insert()` refuses, and SQL Server marks these constraints as not trusted afterwards. The same holds for a view with an `INSTEAD OF` trigger: the rows go straight into the table behind the view. `bulkOptions: { checkConstraints: true, fireTriggers: true }` in the options of the strategy turns the checks and the triggers on, also the one of a view. The load is then slower: in our measurement, 100,000 rows took 0.6 s instead of 0.4 s. Without these options, a database user without the right `ALTER` on such a table gets error 5304.
- **`BulkLoad` writes no value into an identity column.** With MikroORM a given id fails with `ERR_BULK_INSERT_FIELDS`. With Knex, and with a `factory` of your own, identity and computed columns are left out without an error. `COPY` stores a given id.
- **`COPY` ignores a rule of the table (`CREATE RULE`),** without an error.
- **PostgreSQL refuses `COPY` into a view, and into a table with row level security** for a role that the policies count for.
- **Neither runs an SQL fragment as a value,** such as `raw()` of MikroORM. The insert fails.

The toolkit does not switch to another way because of a table or a value. For such a table use `insertMany()`, or choose the batches of `INSERT`, which are much slower, as the strategy of the repository:

```typescript
new KnexRepository(scope, mapper, { ...config, bulkInsertStrategy: new FallbackBulkInsertStrategy() })       // from '/knex'
new MikroRepository(scope, mapper, { ...config, bulkInsertStrategy: new KyselyChunkedBulkInsertStrategy() }) // from '/mikro'
```

The first `bulkInsert()` of a repository reads the columns of the table from the database, and does not read them again. So restart the service after you change the columns or their defaults. For `BulkLoad` you can pass `cacheSchema: false` to the strategy instead.

On SQL Server, use `nvarchar` columns for letters outside the collation of the database.

#### MikroRepository — `resolveMikroBulkInsertStrategy(deps)`

`MikroRepository` calls the resolver itself. So it uses `COPY` on PostgreSQL, and `BulkLoad` on SQL Server when [`onCreateConnection: allowBulkLoad`](#peer-dependencies) is in the configuration of MikroORM. The repository needs no configuration for that:

```typescript
const repo = new MikroRepository(new MikroConnectionScope(orm.em.fork()), mapper, {
  entityClass: UserEntity,
  conditionRegistry,
})

await repo.bulkInsert(stream)
```

In our measurement, 200,000 rows with 5 columns took 0.4 s with `COPY` on PostgreSQL, and 1.7 s in batches. On SQL Server they took 1.2 s with `BulkLoad`, and about 40 s in batches.

Set `bulkInsertStrategy` in the configuration of the repository to use another strategy, or the same one with options, for example `new MssqlBulkLoadBulkInsertStrategy({ timeout: 0 })`.

Selection rules (resolver):

| Detected dialect + resource | Strategy | Mechanism |
|---|---|---|
| `postgres` | `PostgresCopyBulkInsertStrategy` | `COPY ... FROM STDIN` via `pg-copy-streams`, on a connection of MikroORM. With `pgPool`, a call outside a transaction takes its connection from that pool |
| `mssql` | `MssqlBulkLoadBulkInsertStrategy` | TDS `BulkLoad` on a connection of MikroORM; in batches without `allowBulkLoad`. With `mssqlFactory`, a call outside a transaction takes its connection from that factory |
| anything else | `KyselyChunkedBulkInsertStrategy` | Multi-row `INSERT` in batches (default batch 1000, lowered to [what the database takes](#how-many-rows-one-insert-takes)) |

A strategy of your own gets the rows as the mapper returned them. It can hand them on to a strategy of the toolkit, also for another table, or, outside `scope.transaction()`, in a transaction of its own:

```typescript
new KyselyChunkedBulkInsertStrategy().execute({ ...context, table: 'staging' })
context.kysely.transaction().execute((trx) => new KyselyChunkedBulkInsertStrategy().execute({ ...context, kysely: trx }))
```

`bulkInsert()` and `stream()` find the schema as MikroORM does: the one of the entity, else the one of the `EntityManager`, else the one of the configuration. One case can differ from `insert()`: an entity that names the default schema of the database, such as `public`. `insert()` leaves that name out, but `COPY` and `stream()` use it. So they use another table than `insert()` when `search_path` finds a table of that name in another schema first.

Dialect detection reads `kysely.getExecutor().adapter.constructor.name`. Override via the `dialect` field of the resolver deps if needed.

**A connection of your own for `BulkLoad`.** You need this only to keep the load off the pool of MikroORM. `tedious` then converts the values, a `Date` in UTC unless its options say otherwise, and inside a transaction the rows go in batches:

```typescript
import { Connection } from 'tedious'

const mssqlFactory = {
  acquire: () => new Promise<Connection>((resolve, reject) => {
    const c = new Connection(tediousConfig)
    c.on('connect', err => err ? reject(err) : resolve(c))
    c.connect()
  }),
  release: (c, err) => c.close?.(),  // pass err to skip returning a poisoned conn to a pool
}

const strategy = resolveMikroBulkInsertStrategy({
  kysely: orm.em.getKysely(),
  mssqlFactory,
})
```

#### Transaction semantics (Mikro side)

All three strategies run on the connection of the transaction: `COPY`, `BulkLoad` and the batches. So the rows belong to `scope.transaction()` like any other write, and a rollback removes them.

An error of `bulkInsert()` after its rows started to be sent (the input stream failing after its first row, a hook or mapper error on a later row, an error the strategy throws itself) makes the transaction rollback-only, and none of its rows are committed. An error before anything is sent (the input stream failing on its first row, a hook or mapper error on the first row) does not. See [Which errors make a transaction rollback-only](#which-errors-make-a-transaction-rollback-only).

Only a `BulkLoad` with a `factory` of your own cannot run inside a MikroORM transaction, because its connection is another one. Inside `scope.transaction()`, or inside any other MikroORM transaction such as `orm.em.transactional()`, its rows go in batches on the connection of the transaction. Pass `fallbackInTransaction: false` to the strategy to get an error instead. Without a `factory`, and for `PostgresCopyBulkInsertStrategy`, this option has no effect.

#### How many rows one `INSERT` takes

A database limits the parameters of one statement: 65,535 on PostgreSQL, and about 2,100 on SQL Server, which also takes at most 1,000 rows in one `INSERT`.

- **The batched strategies** lower the batch to this limit, also when you pass your own `batchSize`. On SQL Server they put at most 500 values into one statement, so 100 rows with 5 columns. In our measurement, each row took almost twice as long when a statement had 2,000 values. Outside a transaction, the batches sent before a failed one stay saved. Call `bulkInsert()` inside `scope.transaction()` to save all rows or none.
- **`KnexRepository.insertMany()` on SQL Server** splits a larger insert into several statements in one transaction, so either all rows are saved or none. On other databases `insertMany()` sends one statement, and the database rejects it above its limit.
- **A SQL Server table with a trigger** does not let a repository read the saved rows back in the same statement and fails with error `334`, with any number of rows. With an insert trigger, `insert()` and `insertMany()` fail. With an update trigger, `KnexRepository.updateOne()` and `updateById()` fail, while `update()` works. For `MikroRepository`, set `hasTriggers: true` on the entity, and inserts work.
- **A long `$in` list is not split.** On SQL Server, a query of `KnexRepository` fails above about 2,098 values, and `MikroRepository.stream()` above 2,094.

### Listing with Pagination

`listWithPagination` runs `findAll` and `count` in parallel:

```typescript
import { listWithPagination, Paginator } from '@cleverjs/toolkit'

const paginator = new Paginator({ page: 2, perPage: 20 })
const { items, total } = await listWithPagination(userRepo, paginator, condition, { name: 'asc' })
```

The `count` query is skipped when the paginator already carries a total (from a previous call) or when `skipTotal` is set. A cached total is returned and preserved; `total` is `-1` only when it is genuinely unknown (`skipTotal`).

Inside `scope.transaction()`, `listWithPagination` still sends its two reads at once. They share the transaction's one connection, so this gains nothing, but it is safe: both calls only read.

> **Important:** `sort` is **required** when using a paginator with `limit > 1`. Without deterministic ordering, paginated results are undefined. Both `findAll` and `findPartial` throw if a paginator is provided without sort. (`findOne` handles this internally by sorting on the primary key.)

## Utilities

### Paginator

Immutable pagination input with constructor-time validation:

```typescript
import { Paginator } from '@cleverjs/toolkit'

const paginator = new Paginator({ page: 1, perPage: 25 })

paginator.getLimit()     // 25
paginator.getOffset()    // 0
paginator.getPage()      // 1
paginator.getPerPage()   // 25

// Total is the only mutable field — set after count query
paginator.setTotal(100)
paginator.getPageCount() // 4

// skipTotal avoids running a COUNT query
const fast = new Paginator({ page: 1, perPage: 25, skipTotal: true })
```

### Cloner

Deep cloning with strategy pattern. Default strategy uses `structuredClone()`; `JSONCloner` (JSON round-trip with Date/Buffer restoration) is available as an alternative. Supports custom clone logic via the `ICloneable` interface.

```typescript
import { Cloner, JSONCloner } from '@cleverjs/toolkit'

const cloner = Cloner.getInstance() // shared instance, StructuredCloner strategy
const copy = cloner.clone({ nested: { date: new Date(), set: new Set([1, 2]) } })

// Need a different strategy? Construct a dedicated instance — don't mutate the
// shared singleton via setCloner() (deprecated), it affects every consumer.
const jsonCloner = new Cloner(new JSONCloner())

// Custom clone behavior for your classes: implement ICloneable and carry the
// CLONEABLE brand. A bare clone() method is intentionally not enough — that
// duck-typing used to hijack third-party objects (knex QueryBuilder, moment, ...)
// whose clone() means something else entirely.
import { CLONEABLE, ICloneable } from '@cleverjs/toolkit'

class MyEntity implements ICloneable {
  readonly [CLONEABLE] = true
  clone(): this {
    return new MyEntity(/* custom logic */) as this
  }
}
```

### Object Helpers

Available via the main export or the `@cleverjs/toolkit/objects` subpath:

```typescript
import { removeNullish, removeUndefined, isEmptyObject, intersect } from '@cleverjs/toolkit'

removeNullish({ a: 1, b: null, c: undefined })   // { a: 1 }
removeUndefined({ a: 1, b: null, c: undefined })  // { a: 1, b: null }
isEmptyObject({ a: null })                         // true (recursively)
isEmptyObject({ a: new Date() })                   // false — class instances are opaque values
intersect(new Set([1, 2]), new Set([2, 3]))        // Set { 2 }
```

### Streams

Two functions for code that works with Node.js streams, in the `@cleverjs/toolkit/streams` subpath. It needs no peer dependency.

**`writeRow(stream, row)`** writes one row and waits until the stream can take the next one. When the consumer is slow, your code waits instead of filling the memory. When the stream is closed or has failed, the call rejects, so a loop stops at that row:

```typescript
import { PassThrough } from 'stream'
import { pipeline } from 'stream/promises'
import { writeRow } from '@cleverjs/toolkit/streams'

async function fill(output: PassThrough, orders: AsyncIterable<IOrder>): Promise<void> {
  try {
    await writeRow(output, 'id;total\n')
    for await (const order of orders) {
      if (order.total > 0) {
        await writeRow(output, `${order.id};${order.total}\n`)
      }
    }
    output.end()
  } catch (error) {
    output.destroy(error as Error)
  }
}

const output = new PassThrough()
void fill(output, orders)          // not awaited: it ends only when somebody reads
await pipeline(output, response)   // closes `output` when the client leaves
```

Waiting by hand, with `once('drain', …)` or `await once(stream, 'drain')`, never ends when the stream is closed during the wait: `drain` does not come any more.

- **When the stream takes no row for 5 minutes, the call rejects** with the code `ERR_STREAM_IDLE`. Set another limit with `writeRow(stream, row, { idleMs })`. The limit counts the wait of one call.
- **Join the stream to its consumer with `pipeline()`, not with `.pipe()`.** `.pipe()` does not close your stream when the consumer leaves or fails, so `writeRow()` notices it only after the idle limit.
- **Use `pipeline(rows, stream)` alone when you only move rows** from an iterable or a stream into another stream. It waits, stops and closes the source by itself. `writeRow()` is for code that writes row by row inside its own logic.
- **It rejects with the error of the stream.** If the stream has none, the error has the `code` that Node.js uses: `ERR_STREAM_PREMATURE_CLOSE` when the stream was closed, `ERR_STREAM_WRITE_AFTER_END` when it was ended.
- **It does not end or destroy the stream,** and the stream still needs an `error` listener: a write can fail after its call has resolved. `pipeline()` on the reading side is such a listener.
- **It cannot notice every end at once.** A stream made with `emitClose: false` that is destroyed without an error during the wait sends no event, and an HTTP/2 response of Node's compatibility API does not show that the client left between two rows. In both cases the call ends with the idle limit.

**`peekAndReplayStream(stream)`** reads the first item and gives back a stream with all items, the first one included. It is also exported from `@cleverjs/toolkit`.

```typescript
import { peekAndReplayStream } from '@cleverjs/toolkit/streams'

const { first, replayStream } = await peekAndReplayStream(sourceStream)
```

### Other Utilities

```typescript
import { convertToBoolean } from '@cleverjs/toolkit'

// Parse boolean from various formats
convertToBoolean('yes')   // true
convertToBoolean('0')     // false
convertToBoolean(1)       // true
```

> `KnexHelper.getKnex(em)` was removed in the MikroORM v7 migration — `em.getKnex()` no longer exists in v7. Use `em.getKysely()` (or `MikroRepository`'s protected `getKysely()`) for raw query access. Raw queries are [not covered by rollback-only transactions](#what-rollback-only-does-not-cover).

Also exported: `getKeyByValue`, `TClass`, `PropertySchema`, and type guard helpers (`isInstanceOf`, `isExactInstanceOf`) via `@cleverjs/toolkit`.

## Export Subpaths

Engine-bound code is split into per-engine subpaths so each peer dependency stays truly optional.

| Subpath | Contents | Required at import | Required at call |
|---|---|---|---|
| `@cleverjs/toolkit` | Engine-agnostic: `IRepository`, `IConnectionScope`, `ITransactionLock`, `TransactionRolledBackError`, `LockNotGrantedError`, `isUniqueViolation`, `isForeignKeyViolation`, `isDeadlock`, `IBulkInsertStrategy` (contract), `FieldMapper`, `IdentityMapper`, `MikroFieldMapper`, `MikroIdentityMapper`, `Paginator`, `Cloner`, helpers, type guards, `listWithPagination` | none | none |
| `@cleverjs/toolkit/knex` | `KnexRepository`, `KnexConnectionScope`, `PostgresBulkInsertStrategy`, `MssqlBulkInsertStrategy`, `FallbackBulkInsertStrategy`, `MssqlSchemaInspector`, `resolveBulkInsertStrategy`, `resolveTediousDataType` | none | `knex` (you construct it); `pg-copy-streams` for postgres bulk, `tedious` for mssql bulk |
| `@cleverjs/toolkit/mikro` | `MikroRepository`, `MikroConnectionScope`, `KyselyChunkedBulkInsertStrategy`, `PostgresCopyBulkInsertStrategy`, `MssqlBulkLoadBulkInsertStrategy`, `allowBulkLoad`, `KyselyMssqlSchemaInspector`, `detectKyselyDialect`, `resolveMikroBulkInsertStrategy` | `@mikro-orm/core`, `kysely` | `pg` and `pg-copy-streams` for postgres COPY; `tedious` for mssql BulkLoad with a `factory` |
| `@cleverjs/toolkit/objects` | Object helpers only (`removeNullish`, `removeUndefined`, etc.) | none | none |
| `@cleverjs/toolkit/streams` | `writeRow`, `peekAndReplayStream` | none | none |

**Import-time vs. call-time.** Only `/mikro` has load-time peers, and only the two that are structurally part of it: MikroORM's `EntityManager` and the Kysely query builder it exposes via `em.getKysely()`. Every *driver* peer — `tedious`, `pg`, `pg-copy-streams` — is resolved on first use inside the strategy that needs it, so a Postgres-only service can import `/mikro` without an MSSQL driver installed, and an MSSQL-only service can import it without `pg-copy-streams`. Reaching a driver-backed code path without its peer throws a message naming the feature and the install command instead of a bare `MODULE_NOT_FOUND` pointing at package internals.

This is a contract, not a convention: `pnpm check:peers` loads every built entry with each optional peer's resolution forced to fail and asserts the matrix above. It runs in CI after the build, because a single top-level value import anywhere in a barrel's graph silently makes that peer mandatory for every consumer of the entry. When adding an engine-bound module, load its driver through `loadOptionalPeer` (`src/infrastructure/bulk-insert/shared/optionalPeer.ts`) and keep type-only imports written as `import type`.

**ES modules.** The package is CommonJS, and since 4.1 named imports from an ES module work in every entry: `import { Paginator } from '@cleverjs/toolkit'`. Before 4.1 they passed `tsc` and failed when the service started. `import` and `require` load the same copy, which transactions depend on. `pnpm check:esm` checks this on the built package and runs in CI after the build. `@cleverjs/condition-builder` 2.0.0 still has the old problem: from an ES module write `import conditionBuilder from '@cleverjs/condition-builder'` and take the names from it.

## Upgrading from 4.0 to 4.1

4.1 adds functions and repairs defects. These changes can be noticed in a service:

- **`stream()` is typed `Readable`, not `PassThrough`.** It has no writable side. A variable that you declared as `PassThrough` for its result needs the type `Readable`. `bulkInsert()` now takes any `Readable`.
- **A `stream()` fails with `ERR_STREAM_IDLE` when nobody takes a row for 5 minutes.** Before, it could wait for ever and hold a connection. A loop that works longer than that on one row fails now too. Set another limit with `repository.stream(payload, { idleMs })`.
- **A `stream()` that is stopped early inside a transaction ends its query.** Before, the toolkit read the other rows and threw them away, so an error in one of them made the transaction rollback-only. Now such an error counts only when the database has already reported it. That can happen for rows the toolkit read ahead, and always for `knex.raw()` on SQL Server.
- **Another call of the transaction while its stream is open is refused** with the code `ERR_STREAM_OPEN`, a nested `scope.transaction()` and `bulkInsert(repository.stream())` included. The README of 4.0 forbade such calls, but they worked with short results. With large ones they hung. Look for repository calls inside a `for await` over a `stream()`, and read the rows into an array first.
- **MikroORM on PostgreSQL: `bulkInsert()` uses `COPY` by default**, also inside a transaction. Before, it inserted in batches of 1,000 rows. Install `pg` and `pg-copy-streams`. Without them the rows still go in batches, and one warning per process says so. `resolveMikroBulkInsertStrategy()` gives the `COPY` strategy on PostgreSQL now without `pgPool` too, so this also reaches code that calls the strategy itself. Look at these things:
  - PostgreSQL refuses `COPY` into a view, and into a table with row level security. Give such a repository [the batches as its strategy](#what-copy-and-bulkload-do-not-do). A table with a rule (`CREATE RULE`) needs them too, because `COPY` ignores the rule without an error.
  - Outside a transaction, a failed `COPY` saves no row at all. Before, the batches sent before the error stayed saved.
- **MikroORM on SQL Server: add `onCreateConnection: allowBulkLoad`** to [the configuration of MikroORM](#peer-dependencies), and `bulkInsert()` uses `BulkLoad`, also inside a transaction. Without the line it still inserts in batches, and prints one warning per process. The line changes these things:
  - `INSERT` triggers do not run, and foreign keys and `CHECK` constraints are not checked. The batches of 4.0 did both. To keep them, configure the repository with `new MssqlBulkLoadBulkInsertStrategy({ bulkOptions: { checkConstraints: true, fireTriggers: true } })`. Without these options, a database user without the right `ALTER` on such a table gets error 5304.
  - A number with a fraction for an integer column fails. The batches cut the fraction off.
  - The request timeout of the connection, 60 seconds by default, counts the whole load and not one batch. For a longer load, pass `timeout` to the strategy.
  - Outside a transaction, a failed load saves no row at all. Before, the batches sent before the error stayed saved.
  - For a column with a default, a mix of `undefined` and values is refused.
  - A very small insert takes a little longer: 10 rows took 5 ms instead of 2 ms in our measurement.
- **MikroORM on SQL Server: remove a `factory` that you made only to get `BulkLoad`**, and add the line above. With a `factory` the strategy works as before, outside a transaction only.
- **MikroORM: a given id of an autoincrement key is not dropped any more.** Before, `bulkInsert()` ignored it without an error, and the database chose another one. Now PostgreSQL stores it, and SQL Server refuses it. Only `BulkLoad` with a `factory` still leaves it out. Look for rows with an id that you did not mean, such as `id: 0`. `null` and `undefined` still give the id of the database.
- **MikroORM: `bulkInsert()` stores a `Date` as `insert()` does**, in the time zone of the MikroORM configuration, unless you configured `BulkLoad` with a `factory`. Before, a `timestamp` column without a time zone got the time in the zone of the process, and on SQL Server a `datetime2` column got a time that was up to 2 ms off.
- **SQL Server with `BulkLoad`: a text that is too long** gives an error that names the column. The error 4815 of the server, with its `number`, is on the `cause`.
- **MikroORM: a bulk insert strategy of your own** now gets the autoincrement key too, when the rows have that field. Before, the toolkit left it out.
- **MikroORM: an array for a JSON column is stored as JSON.** Before, PostgreSQL refused it, and stored an empty one as `{}`.
- **MikroORM: an SQL fragment as a value, such as `sql` of Kysely, fails** with `COPY` and `BulkLoad`. The batches run it, as before.
- **MikroORM: `bulkInsert()` and `stream()` use the schema of the `EntityManager` or of the configuration** when the entity names none, as `insert()` does. Before, they used the table that the database found by its bare name, and that could be another one. An entity that names the default schema [can still differ](#mikrorepository--resolvemikrobulkinsertstrategydeps).
- **MikroORM: `getTable()` returns `schema.table` in that case,** and not the bare name. Look for a subclass that puts it into SQL of its own as `"${this.getTable()}"`, or uses it as the key of a lock.
- **Knex on PostgreSQL: `bulkInsert()` writes some values in another way.** Look at two cases. A `Date` in a `timestamp` column without a time zone was stored in UTC, and is now stored in the time zone of the process. A field with `undefined` gets the default of the column, and not `NULL`. Arrays and `Buffer` values are now written as `insert()` writes them.
- **Another call of the transaction while its `bulkInsert()` runs is refused** with the code `ERR_BULK_INSERT_OPEN`, with both repositories. With MikroORM such a call worked before, because the connection was free between two batches. With Knex, a call made by the source of the insert waited for ever on PostgreSQL, and on SQL Server it failed with `Can't rollback transaction`. A parallel one, such as `Promise.all([repo.bulkInsert(rows), other.insert(row)])`, worked on PostgreSQL, and on SQL Server only for the first insert of a repository. Await them one after another. The same goes for two parallel `bulkInsert()`, and for a bulk insert strategy of your own that calls a repository of the same transaction. See [Read and write at the same time](#read-and-write-at-the-same-time-choose-the-connection-yourself).
- **A `bulkInsert()` fails with `ERR_STREAM_IDLE` when its source gives no row for 5 minutes**, the first row included. This can hit `bulkInsert(repository.stream(payload))` with a query that takes longer than that. Raise the limit with `bulkInsert(rows, { idleMs })`. It can also hit a source that reads from the same pool: outside a transaction, `COPY` and `BulkLoad` of `MikroRepository` hold one connection of the pool to its last row, where the batches gave it back in between. Such a source needs a second connection.
- **All rows of one `bulkInsert()` must have the same fields**, with both repositories on every database. Otherwise the insert fails with `ERR_BULK_INSERT_FIELDS`. Before, a field that a later row did not have was filled with `NULL` or with the default of the column, depending on the database and the strategy. A field that only a later row had was dropped without an error. Look for sources that leave a field out where it has no value, and give it `null` there. With MikroORM, a row that left a field out got the default of the column. To keep that, give `undefined` and not `null`:

  ```typescript
  { name: 'Ana', city: 'Bled' }, { name: 'Bor' }                  // 4.0: Bor got NULL or the default. 4.1: refused
  { name: 'Ana', city: 'Bled' }, { name: 'Bor', city: null }      // NULL
  { name: 'Ana', city: 'Bled' }, { name: 'Bor', city: undefined } // the default; BulkLoad refuses the mix
  ```

- **SQL Server with `BulkLoad`: an explicit `null` is stored as `NULL`.** Before, the column got its default. So a `null` for a `NOT NULL` column with a default fails now. For a column with a default, `undefined` still gives the default when every row has it, and is refused when only some rows have it. `bulkOptions: { keepNulls: false }` in the options of the strategy brings back the default for both.
- **SQL Server with `BulkLoad`: a time keeps its milliseconds** in a `datetime2`, `datetimeoffset` or `time` column. Before, it was rounded to the full second without an error, and a time after 23:59:59.5 made the load fail.
- **A hook and a mapper see the first row of a `bulkInsert()` once.** Before, they got it twice.
- **On PostgreSQL below 16, `bulkInsert()` fails now** with a syntax error of the server. The toolkit supports PostgreSQL 17 and later.
- **Unit tests that give `MikroRepository` a mocked `EntityManager`:** `bulkInsert()` and `stream()` now call `getDriver().getSchemaName()` and `getPlatform().getDefaultSchemaName()` on it.
- **On PostgreSQL, a `stream()` outside a transaction now opens one for the time of the read.** If the server sets `idle_in_transaction_session_timeout`, it ends a stream whose reader rests longer than that. Before, it did not.
- **PostgreSQL: a `bulkInsert()` that was not awaited** no longer leaves its rows in the table when the transaction rolls back at that moment.
- **Knex on SQL Server: an `updateOne()` or `updateById()` that was not awaited**, and whose second statement comes after the callback has returned, now rolls the transaction back. Before, the transaction could commit without the update. On PostgreSQL and with MikroORM it still can, so await every call.
- **`MikroRepository.stream()` takes property names** in `select`, `sort` and `condition`, as `findAll()` does. Before, a property whose column has another name failed there. Column names still work, but a name that is a property, and also the column of another property, means the property now.
- **`MikroRepository.stream()` works for an entity with a one-to-many relation.** Before, it failed with a `TypeError`.
- **`MikroRepository.stream()` on SQL Server** is slower: 200,000 rows took 0.5 s instead of 0.2 s in our measurement, and it can show changes made after it began. In return, a lost connection no longer hangs it or ends the process. It needs a `tedious` newer than 20.0.0, which [`@mikro-orm/mssql` 7.2.13 or later](#raise-mikroorm-and-its-driver-package-to-7213-or-later) brings. On PostgreSQL, `stream()` became three to four times faster.
- **Narrower peer ranges:** `knex` `>=3.3.0 <3.4.0` (was `^3.0.0`), `kysely` `>=0.29.9 <0.30.0` (was `>=0.27.0`), `tedious` `^20.0.0` (was `^19.0.0 || ^20.0.0`). A service on another version gets a peer warning, or an error if its package manager is strict about peers. Raise the package.

## Migrating from 3.x to 4.0

4.0 changes two things:

- **Rollback-only transactions, on MikroORM and on Knex.** A repository error caught inside `scope.transaction()` no longer lets the transaction commit. See [Connection Scope (Transactions)](#connection-scope-transactions).
- **One `EntityManager` fork per `MikroRepository` call.** Calls no longer share objects, and a failed write no longer reaches a later call. See [MikroRepository: each call works in its own EntityManager fork](#mikrorepository-each-call-works-in-its-own-entitymanager-fork).

The public API is the same, plus one new export: `TransactionRolledBackError` from `@cleverjs/toolkit`. The checks below are ordered by what a service is most likely to hit first. Checks labelled (MikroORM) apply only to `MikroRepository`; the others apply to both repositories.

### Raise MikroORM and its driver package to 7.2.13 or later

The `@mikro-orm/core` peer range is now `^7.2.13` (it was `^7.0.0`). MikroORM 7.2.13 brings kysely 0.29.9, which fixes two things:

- On SQL Server, it releases the pooled connection when SQL Server ended a transaction. On 7.2.3, each such transaction leaked one connection from the pool.
- On PostgreSQL, it reports `AbortedTransactionError` instead of success for a transaction that committed nothing.

Raise every `@mikro-orm/*` package of the service together, to the same version: `@mikro-orm/core` and the driver package (`@mikro-orm/postgresql` or `@mikro-orm/mssql`), plus `@mikro-orm/decorators` or `@mikro-orm/migrations` if the service uses them. The kysely fix comes with the driver package: it installs `@mikro-orm/sql`, which pins its kysely version. Raising only `@mikro-orm/core` clears the peer warning but keeps the old kysely. On SQL Server it also keeps `tedious` 20.0.0, and with toolkit 4.1 the first `stream()` then ends the process. Do not force an older `tedious` with an override either. `pnpm why kysely` must show 0.29.9 or later under `@mikro-orm/sql`.

### What to check in a service

1. **A `try/catch` or `.catch()` around a repository call inside `scope.transaction()`.** In 3.x, a caught error could commit the rest of the transaction on SQL Server, or report success for a commit that saved nothing on PostgreSQL. In 4.0 the transaction becomes rollback-only and ends in `TransactionRolledBackError`; nothing is committed. Rethrow the error, or [nest the step in its own `scope.transaction()`](#survive-an-error-nest-the-step-in-its-own-scopetransaction). The [ESLint rule below](#find-the-patterns-with-eslint) finds these places.
2. **Unit tests that give `MikroRepository` a mocked `EntityManager`** (MikroORM), for example through a stub scope. Each call now uses `em.fork({ clear: true, keepTransactionContext: true })`, `em.getTransactionContext()` and the fork's `getUnitOfWork(false).getIdentityMap()`. A mock without them fails, for example with `fork is not a function`.
3. **Error handlers that pick the response by the error class** (a unique violation → 409, and the like) around `scope.transaction()`. Where the callback caught the database error, they now get `TransactionRolledBackError`, with the database error in `cause`. Look at `cause` too, or use [`isUniqueViolation()` and the like](#recognise-a-database-error) (since 4.1), which do. With MikroORM, the `cause` from `stream()` and `bulkInsert()` is the raw driver error, not a `DriverException`. A refused `scope.lock()` gives a `LockNotGrantedError`.
4. **`Promise.all` and the like over repository calls inside a transaction.** See [Rules for code inside a transaction](#rules-for-code-inside-a-transaction). The ESLint rule finds direct uses.
5. **Retries.** A retry of a deadlock or a serialization failure must run the outermost transaction again, match the codes on the error and its `cause`, and build its data again on each attempt. See [Retry deadlocks and serialization failures](#retry-deadlocks-and-serialization-failures).
6. **Code that expects one object per related row** (MikroORM). Two reads now return two objects for the same related row. Compare by primary key.
7. **A change made through the `EntityManager` that a repository write was expected to save** (MikroORM). Outside a transaction, an entity changed after `scope.getConnection().findOne(...)`, an `em.create(...)`, or a `findPartial()` result changed in memory is no longer saved by a later repository write. Save the change through a repository call. Inside a transaction, such a change made through the `EntityManager` is still saved at commit; when you move it to a repository call, remove the `EntityManager` change, or it is saved twice.
8. **A change to a related entity, expected to be saved by a later write** (MikroORM). This covers a related entity or a collection item reached through a read result, and a related entity the caller passes to a write. In 3.x any later write of the request saved such a change. In 4.0 no repository write does. Save it through the repository of that entity.
9. **A mapper that reads fields of a related entity in `toEntity`** (MikroORM). It receives the call's reference with only the key, and the other fields are `undefined`. Compute derived values in the service before the write, or in the `beforeInsert` hook.
10. **A domain class with `#private` fields used as write data with a relation value** (MikroORM). Such a write fails with `TypeError` (`Cannot read private member ...`), also when the relation value is `ref(WriterEntity, 1)`. Use TypeScript `private` fields, or pass a plain object, for write data that carries a relation value.
11. **Subscribers** (MikroORM). `args.em` is now the call's own fork, not the request's `EntityManager`. Reads through it and rows added in `onFlush` still work.
12. **A `stream()` inside a transaction that the code stops reading early.** Since 4.1 its query is ended before the next call and the commit. 4.0 read it to the end instead. See the stream rules in [Rules for code inside a transaction](#rules-for-code-inside-a-transaction).
13. **A custom `IConnectionScope` with its own `transaction()`.** It gets no rollback-only. With MikroORM it gets one fork per call, but not lazy loading after its transaction ends. Pass its transactions to `MikroConnectionScope.transaction()` or `KnexConnectionScope.transaction()` instead. See [What rollback-only does not cover](#what-rollback-only-does-not-cover).
14. **Raw queries and methods a subclass of a repository adds.** They are not covered by rollback-only. Follow the rules by hand there.
15. **Jobs outside a request** (MikroORM). Nothing to change: repository calls on `orm.em` outside `RequestContext` now work.
16. **`bulkInsert()` inside a MikroORM transaction the toolkit did not open** (`orm.em.transactional()`, `em.begin()`). In 3.x COPY / BulkLoad wrote its rows outside that transaction, so they stayed after a rollback. Now they are written inside it. With `fallbackInTransaction: false` such a call throws instead of writing outside the transaction; since 4.1 this holds only for BulkLoad with a `factory`, because the others run inside the transaction. With `disableTransactions` there is no transaction, so COPY / BulkLoad run directly.

### Behaviour that did not change, worth knowing

These are the same as in 3.1.1, all with MikroORM.

- **A new, unsaved entity passed as a relation value stays marked saved, with an id, after a failed write.** A retry with the same object fails on the foreign key. Create the entity again, or save it in its own call first.
- **A `bulkInsert()` that fails because its rows hold a related entity adds these rows to that entity's loaded collection.** A later write with that entity does not save them.
- **`update()` by condition with an entity in a polymorphic relation writes the wrong type**: the entity's id goes into the type column. `updateOne()` and `updateById()` write the right link.

### Find the patterns with ESLint

The block below warns on `try/catch`, `.catch()` and `Promise.all` / `allSettled` / `any` / `race` inside a function passed to any method named `transaction`. It is not a whole config file. Merge it into the service's own `eslint.config.mjs`:

1. Add the `import` at the top, unless the file already imports `typescript-eslint`.
2. Add the two constants and the `transactionRules` object.
3. Add `transactionRules` at the end of the array the file exports.
4. If the service already sets `no-restricted-syntax` for `.ts` files, move the three entries into that list instead: a later setting of the rule replaces an earlier one.

```javascript
import tseslint from 'typescript-eslint'

const tx = "CallExpression[callee.property.name='transaction'] > :function"
const nestedTx = "CallExpression[callee.property.name='transaction']"

const transactionRules = {
  files: ['**/*.ts'],
  languageOptions: { parser: tseslint.parser },
  rules: {
    'no-restricted-syntax': [
      'warn',
      {
        selector: `${tx} TryStatement:not(:has(${nestedTx}))`,
        message:
          'try/catch inside scope.transaction(): a caught repository error still fails the whole transaction (it ends in TransactionRolledBackError). Rethrow it, or put the step in its own scope.transaction() to go on after it.',
      },
      {
        selector: `${tx} CallExpression[callee.property.name='catch']`,
        message:
          '.catch() inside scope.transaction(): a caught repository error still fails the whole transaction (it ends in TransactionRolledBackError). Rethrow it, or put the step in its own scope.transaction() to go on after it.',
      },
      {
        selector: `${tx} CallExpression[callee.object.name='Promise'][callee.property.name=/^(all|allSettled|any|race)$/]`,
        message:
          'Promise.all inside scope.transaction(): a transaction has one connection, so parallel repository calls gain nothing; with MikroORM on SQL Server a write queued behind a call that ended the transaction is committed outside it. Await the calls one by one.',
      },
    ],
  },
}

// export default [ ...the service's existing entries, transactionRules ]
```

What it does not see:

- Code in a helper the callback calls. Only the callback's own body is checked.
- A `try/catch` that contains a nested `transaction(...)` call is not flagged, because that is the allowed pattern. A `.catch()` on a nested transaction is flagged, so write that pattern with `try/catch`.

## License

MIT
