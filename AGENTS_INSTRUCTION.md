# @cleverjs/toolkit — AI Reference

> Concise API reference for AI assistants. Read this instead of exploring the source tree. The pages in `docs/` explain the same with examples; `CHANGELOG.md` says what a new version changes for a service.

## Package overview

TypeScript library: generic Repository pattern, bulk insert strategies, connection scoping (transactions), deep cloning, pagination, and object helpers. All ORM/DB peer dependencies are optional for tree-shaking.

**Import paths:**

```ts
// Engine-agnostic core: interfaces, mappers, utilities, IBulkInsertStrategy contract
import { IRepository, IConnectionScope, ITransactionLock, TransactionRolledBackError, LockNotGrantedError, FieldMapper, IdentityMapper, Paginator, ... } from '@cleverjs/toolkit'

// Knex-backed repository, scope, and bulk insert strategies (drivers loaded on use)
import { KnexRepository, KnexConnectionScope, resolveBulkInsertStrategy, ... } from '@cleverjs/toolkit/knex'

// MikroORM-backed repository, scope, and Kysely-based bulk insert strategies (load-time peers: @mikro-orm/core, kysely)
import { MikroRepository, MikroConnectionScope, resolveMikroBulkInsertStrategy, ... } from '@cleverjs/toolkit/mikro'

// Object helpers only
import { removeNullish, removeUndefined, ... } from '@cleverjs/toolkit/objects'

// Stream helpers only
import { writeRow, peekAndReplayStream, readLines, inBatches, StreamLimit } from '@cleverjs/toolkit/streams'
```

> Engine-bound symbols (`KnexRepository`, `MikroRepository`, `KnexConnectionScope`, `MikroConnectionScope`, all concrete bulk-insert strategies) are **not** exported from the root barrel `@cleverjs/toolkit` — import from `/knex` or `/mikro` subpath so peers stay optional.

> CommonJS package. Named imports from ES modules work since 4.1 (`pnpm check:esm` guards it), and from `@cleverjs/condition-builder` since its 3.0.

---

## 1. Repository pattern

### IRepository\<DomainEntity, PrimaryKey\>

Generic repository interface. Two implementations: `MikroRepository` (MikroORM) and `KnexRepository` (raw Knex).

```ts
interface IRepository<DomainEntity = any, PrimaryKey extends keyof DomainEntity = never> {
  readonly primary?: string[]

  findOne(condition: Condition): Promise<DomainEntity | null>
  findById(id: TPrimaryKeyPayload): Promise<DomainEntity | null>
  findAll(payload?: IFindAll): Promise<DomainEntity[]>
  findPartial<R = Partial<DomainEntity>>(payload: IFindAllWithSelect): Promise<R[]>
  count(condition?: Condition): Promise<number>
  insert(data: Omit<DomainEntity, PrimaryKey>): Promise<DomainEntity>
  updateOne(condition: Condition, data: Partial<PropertySchema<DomainEntity>>): Promise<DomainEntity>
  updateById(id: TPrimaryKeyPayload, data: Partial<PropertySchema<DomainEntity>>): Promise<DomainEntity>
  update(condition: Condition, data: Partial<PropertySchema<DomainEntity>>): Promise<number>
  delete(condition: Condition): Promise<number>
  deleteById(id: TPrimaryKeyPayload): Promise<number>
  insertMany<R = any[]>(items: Omit<DomainEntity, PrimaryKey>[], options?: { batchSize?: number }): Promise<R>
  bulkInsert(stream: Readable & AsyncIterable<DomainEntity>): Promise<number>
  stream<R>(payload: IFindAllWithSelect, options?: { idleMs?: number }): Readable & AsyncIterable<R>
}

// TPrimaryKeyPayload = string | number | Date | Record<string, string | number | Date>
```

**Constraints:**
- `findAll` / `findPartial` / `stream`: when `paginator` is provided with `limit > 1`, `sort` is **required** (throws otherwise); `stream` needs it with any `paginator`.
- `conditionRegistry` starts empty: register `KnexConditionAdapter` (`AdapterType.KNEX`), or `MikroOrmConditionAdapter` (`AdapterType.MIKROORM`) plus `KyselyConditionAdapter` (`AdapterType.KYSELY`) for `stream()`. Without it, the first call with a condition throws `Serializer '...' not registered`. Each adapter takes `{ dialect: 'postgres' }` or `{ dialect: 'mssql' }`, the database of the connection; `KnexConditionAdapter` throws for a wrong name, the other two do not notice it.
- `null` or `undefined` in a call of the builder throws, also in `create({ field: null })`. `IS NULL`: `.where('field').isNull()` or `{ field: { $isnull: true } }`.
- `$ilike` on SQL Server is sent as `LIKE`, and the collation of the column decides about upper and lower case.
- A condition without fields matches every row, also in `update()` and `delete()`.
- `findPartial` and `insertMany` do not map their result. `findPartial`: column names with Knex, property names plus the primary key with MikroORM. `insertMany`: the saved rows with Knex, the primary keys with MikroORM.
- `insertMany` (4.1): at most `batchSize` rows in one `INSERT` (default 1000, lowered to what the database takes; not a positive integer: throws, nothing sent). Several statements run in one transaction, the open one of the scope or an own one: an awaited call saves all rows or none. Not awaited inside `scope.transaction()`, it can be saved in part without an error of the transaction. MikroORM cuts further by its own `batchSize` (300) when the mapper returns entities. From about 10,000 rows use `bulkInsert()`, unless the ids are needed.
- Result of `insertMany`: Knex on SQL Server can return the rows in another order than the items, so match them by a field, never by the index. Knex on MySQL: one generated id for each statement. Mikro: `ids[i]` is the key of `items[i]` (4.1), a plain value; `bigint` as text, a composite key as `{ property: value }`. It does not run `onCreate` (`insert` does); custom types run.
- **Mikro on SQL Server: `flush()` and `em.insertMany()` of MikroORM give new ids to the wrong rows, without an error** (seen from about 150 new rows, in some tables from 50): children go under the wrong parent, and columns that the database fills are mixed up in the entities. `insertMany` of the repository is right from 4.1, wrong before. For code that uses the EntityManager: `useBatchInserts: false` in the MikroORM config of the SQL Server connection only (300 orders with a line each: about 2 s in place of 0.1 s; no help for `em.insertMany(Entity, plainObjects)`), or give the key in the service. `insertMany` sends `merge into` there. The rows go one by one (300 rows: 1 to 2.5 s) with a sub-select as a value (`raw('select …')`), with a custom type that puts SQL around its value, and with what `merge` refuses, such as `raw('next value for …')`; `raw('getdate()')` is fine. Never rely on ids that rise in the order of the items: items that lack a field whose column has a database default go in a statement of their own. Give every item the same fields (`null` stores `NULL`, not the default) or sort by an own column. A view with an `INSTEAD OF INSERT` trigger returns `0` for each row.
- **`MikroRepository.stream` applies no MikroORM filters,** also not those that are on by default (soft delete, tenant), and no condition of a single-table inheritance. `findAll` applies them. Put such a filter into `condition`.
- `select`, `sort` and `condition` take domain names. `MikroRepository.stream` takes property and column names too (4.1; before, only column names); a name that is both means the property. Its rows have domain names, a relation as its key, and values as the driver gives them (PostgreSQL: a time as text).
- `findById` / `updateById` / `deleteById`: sugar over `findOne`/`updateOne`/`delete` with an equality condition on `repository.primary`. Scalar for a single-column key; `{ name: value }` for composite keys, with the names in `repository.primary`: column names with Knex, property names of the entity with MikroORM, never domain names. Throw on: no primary key configured, nullish id, scalar for composite key, missing/extra/null keys in the object payload — misuse never widens the filter. Helper `buildPrimaryKeyCondition(primary, id)` is exported for custom implementations.
- `updateOne`: throws if zero or more than one entity matches the condition, and (KnexRepository) if the row is deleted between its SELECT and UPDATE. A transaction at the default isolation level does not prevent that. No row, or a row deleted meanwhile: `code` is `ERR_UPDATE_NOT_FOUND` (4.5), for a 404; the other errors of `updateOne` have no code. `MikroRepository` does not notice such a delete: it returns the object as if saved. It also sends only the fields that differ from the row it read, so a concurrent change can stay. When the update must depend on the current value, use `update(condition, data)` and check the returned number.
- `KnexRepository.insert` / `updateOne` use `INSERT/UPDATE ... RETURNING` on PostgreSQL/MSSQL. On dialects without RETURNING (e.g. MySQL) they re-fetch the row with one extra SELECT (by payload PK values, else by `insertId` — trusted only on mysql/mysql2, single-column PK, positive integer). If the row cannot be identified, they throw — configure `primary`.
- SQL Server: on a table with an insert trigger, `insert` / `insertMany` fail with error 334 (`updateOne` / `updateById` of `KnexRepository` with an update trigger); for `MikroRepository`, set `hasTriggers: true` on the entity.

### IMapper\<DomainEntity, DBEntity\>

Separates domain models from DB entities. Every repository requires a mapper.

```ts
interface IMapper<DomainEntity, DBEntity> {
  toDomain(entity: DBEntity): DomainEntity
  toEntity(data: DomainEntity): DBEntity
  toPersistence(domain: Partial<PropertySchema<DomainEntity>>): Partial<DBEntity>
  getFieldMapping(): Record<string, string> | undefined
}
```

### Built-in mappers

Four built-in implementations cover the common cases. Use a custom `IMapper` only for complex transformations (computed fields, nested objects).

| Mapper | Use case | `toEntity()` returns |
|---|---|---|
| `IdentityMapper<Entity>` | Knex — domain and DB shapes identical | plain object |
| `FieldMapper<Domain, DBEntity>` | Knex — domain and DB have different field names | plain object |
| `MikroIdentityMapper<Domain, DBEntity>` | MikroORM — same field names | class instance (`new EntityClass()`) |
| `MikroFieldMapper<Domain, DBEntity>` | MikroORM — different field names | class instance (`new EntityClass()`) |

MikroORM's identity map requires entity class instances, not plain objects. The `Mikro*` mappers handle this via `new EntityClass()` + `Object.assign()`.

```ts
// Knex — identity (same field names)
new IdentityMapper<User>()
new IdentityMapper<User>(['email', 'name'])  // optional field whitelist

// Knex — field mapping (keys = domain names, values = DB column names)
new FieldMapper<User, UserRow>({ isActive: 'is_active', createdAt: 'created_at' })

// MikroORM — identity
new MikroIdentityMapper<User, UserEntity>(UserEntity)

// MikroORM — field mapping (keys = domain names, values = property names of the entity, not column names)
new MikroFieldMapper<User, UserEntity>(UserEntity, { isActive: 'active' })
```

### Query types

```ts
interface IFindAll {
  condition?: Condition        // from @cleverjs/condition-builder
  paginator?: Paginator
  sort?: ISort
}
interface IFindAllWithSelect extends IFindAll {
  select?: string[]
}
interface ISort { [field: string]: 'asc' | 'desc' }
```

### IRepositoryHooks\<DomainEntity\>

Optional write lifecycle hooks passed to repository constructors. Runs before mapper transformation on all write paths (`insert`, `insertMany`, `updateOne`, `update`, `bulkInsert`).

```ts
interface IRepositoryHooks<DomainEntity> {
  beforeInsert?(data: DomainEntity): DomainEntity
  beforeUpdate?(data: Partial<PropertySchema<DomainEntity>>): Partial<PropertySchema<DomainEntity>>
}
```

### MikroRepository

Targets MikroORM **v7**, which replaced Knex with Kysely as the underlying query builder. `getKysely()` returns the Kysely instance bound to the current scope (transactional inside `scope.transaction()`).

```ts
class MikroRepository<
  DBEntity extends BaseEntity,
  DomainEntity,
  TPrimaryKey extends keyof DomainEntity = never
> implements IRepository<DomainEntity, TPrimaryKey> {
  constructor(
    scope: IConnectionScope<EntityManager>,
    mapper: IMapper<DomainEntity, DBEntity>,
    config: IMikroRepositoryConfig<DBEntity, DomainEntity>,
  )
  protected getKysely(): Kysely<any>   // access underlying Kysely (transactional when in tx)
  protected getTable(): string         // the table, as `schema.table` when the entity, the EntityManager or the configuration names a schema (4.1)
}

interface IMikroRepositoryConfig<DBEntity extends BaseEntity = any, DomainEntity = any> {
  entityClass: EntityName<DBEntity>
  conditionRegistry: ConditionAdapterRegistry
  hooks?: IRepositoryHooks<DomainEntity>
  /**
   * Bulk insert backend. Defaults to `resolveMikroBulkInsertStrategy({ kysely })`:
   * COPY on PostgreSQL, BulkLoad on SQL Server, multi-row INSERT in batches elsewhere.
   */
  bulkInsertStrategy?: IMikroBulkInsertStrategy
}
```

**One EntityManager fork per call (4.0).** Every method that goes through MikroORM (all except `stream()` and `bulkInsert()`, which use Kysely) works in its own `em.fork()` of the scope's EntityManager, with an empty identity map; inside a transaction the fork keeps the transaction context. Consequences:

- Two calls never share related objects: compare related entities by primary key, not by identity.
- A change to an entity reached through a read result (related entity, collection item) is not saved by any later repository write.
- Outside a transaction, a change made through the EntityManager (`scope.getConnection()`, `em.create`) or to a `findPartial()` result is not saved by a repository write. Inside `scope.transaction()`, MikroORM flushes the transaction's EntityManager at commit: everything in it is saved then, including entities loaded through `scope.getConnection()` before or inside the transaction and `em.create(...)` made inside it.
- `insert` / `insertMany` / `updateOne` / `updateById` replace a saved related entity (or its `ref()`) with the fork's own reference holding only the key (`update()` by condition does not). A mapper's `toEntity` must not read other fields of related entities; a change to a held related entity is not saved. A new related entity without a primary key is passed as it is: after a failed write it keeps an id and stays marked saved, so it must not be reused.
- Lazy loading (`Reference.load()`, `Collection.init()`, `wrap(e).init()`) works after a transaction ends, because `MikroConnectionScope` moves the call forks to the enclosing transaction, or out of any transaction after the outermost one. A custom `IConnectionScope` that runs its own transaction does not get this.
- Unit tests that mock the EntityManager must provide `fork()`, `getTransactionContext()` and the fork's `getUnitOfWork(false).getIdentityMap()`. `bulkInsert()` and `stream()` (4.1) also call `getDriver().getSchemaName()` and `getPlatform().getDefaultSchemaName()`, and `stream()` calls `compile()` on the Kysely query. `insertMany()` (4.1) calls `getPlatform().usesOutputStatement()`, and `transactional()` for more than one row. A mocked Knex transaction needs `isCompleted()`.
- Subscribers receive the call's fork as `args.em`. Calls on `orm.em` outside `RequestContext` work.
- Repositories do not cache, on purpose: cache in the service layer, around the repository call. Never set `resultCache.global` of MikroORM. `MikroRepository` does not use it for the rows of its own table (4.1), but related rows that MikroORM loads in a query of their own still come from it: they can be old, and an update of such a row can be lost without an error.
- With `replicas` (MikroORM), `updateOne` / `updateById` read and write on the primary database (4.1). Outside a transaction `findOne`, `findById`, `findAll`, `findPartial` and `count` read from a replica, so a row just inserted can be missing; inside `scope.transaction()` everything goes to the primary.

Full list for services upgrading: `docs/upgrading-to-4.0.md`, then `CHANGELOG.md`.

**MikroORM 7 setup notes:**

- Recommended entity declaration is `defineEntity({ class, tableName, properties: p => ({...}) })` from `@mikro-orm/core`. No decorators, no `reflect-metadata`, no `experimentalDecorators` / `emitDecoratorMetadata` in tsconfig. Pass the resulting schema to `MikroORM.init({ entities: [...] })`; pass the class to `entityClass`/`MikroIdentityMapper` (the class still carries the metadata).
- Decorators are still supported via the optional `@mikro-orm/decorators` package — `/legacy` (TS experimental, needs `reflect-metadata` + `metadataProvider: ReflectMetadataProvider`) or `/es` (stage-3 standard, explicit `type` annotations required). Install separately if you want them; not needed for `defineEntity`.
- `orm.schema.dropSchema()` / `createSchema()` were renamed to `drop()` / `create()`.
- `em.getKnex()` is **gone**. `em.getKysely()` is the v7 equivalent; the repository wraps it via `getKysely()`.

### KnexRepository

```ts
class KnexRepository<
  DBEntity,
  DomainEntity,
  TPrimaryKey extends keyof DomainEntity = never
> implements IRepository<DomainEntity, TPrimaryKey> {
  constructor(
    scope: IConnectionScope<Knex>,
    mapper: IMapper<DomainEntity, DBEntity>,
    config: IKnexRepositoryConfig<DomainEntity>,
  )
}

interface IKnexRepositoryConfig<DomainEntity = any> {
  table: string
  primary?: string[]
  bulkInsertStrategy?: IBulkInsertStrategy<Knex>
  conditionRegistry: ConditionAdapterRegistry
  hooks?: IRepositoryHooks<DomainEntity>
}
```

---

## 2. Connection scope (transactions)

Uses `AsyncLocalStorage` internally. Nested `transaction()` calls create savepoints; an `isolationLevel` on a nested one is ignored without an error.

**Create one scope instance per database and give it to every repository.** A `KnexRepository` on another scope instance writes outside the transaction, on its own connection: its rows stay after a rollback, and nothing reports it. The same holds for a `MikroConnectionScope` built on another fork.

```ts
type IsolationLevel = 'read uncommitted' | 'read committed' | 'repeatable read' | 'serializable'

interface IConnectionScope<TConnection = unknown> {
  getConnection(): TConnection      // base connection or active transaction
  isInTransaction(): boolean
  transaction<T>(fn: () => Promise<T>, options?: { isolationLevel?: IsolationLevel }): Promise<T>
}
```

| Class | TConnection | Requires |
|---|---|---|
| `MikroConnectionScope` | `EntityManager` | `@mikro-orm/core` |
| `KnexConnectionScope` | `Knex` | `knex` |

**Rollback-only (4.0).** A transaction becomes *rollback-only* when a repository call in it fails with a database error, or when `scope.lock()` or `scope.stream()` fails: it can then only roll back. Each `scope.transaction()` call, nested ones included, is its own transaction for this; a call affects the innermost one it runs in. Applies to `MikroConnectionScope` + `MikroRepository` and `KnexConnectionScope` + `KnexRepository`, every repository method including `stream()` and `bulkInsert()`:

- The callback throws an `Error` → rollback, the same error is rethrown. Exception, Knex on PostgreSQL: when the connection was lost before the throw, the caller gets the error of the connection. Always throw an `Error`: a rejection without a value also rolls back and rejects, but Knex gives `Transaction rejected with non-error: undefined` (on SQL Server also in place of `null`, `0`, `false` and `''`).
- A repository call fails with a database error → its error reaches the caller unchanged, and the innermost transaction becomes rollback-only. Which errors count: MikroORM, all methods but `stream()` / `bulkInsert()`: `DriverException`. Knex, same methods: any error of a query the repository sent, including knex pre-send errors such as `Undefined binding(s)`. `stream()` of the repositories and of the scope: any error of the query (not the row mapper). `bulkInsert()`: any error once rows are being sent (input stream after its first row, hook or mapper on a later row, the strategy); an error before anything is sent (input stream failing on its first row, hook or mapper on the first row) does not count. Toolkit errors about the data (`Entity to update not found`) and mapper / hook errors elsewhere do not count. Neither do `ERR_STREAM_OPEN`, `ERR_BULK_INSERT_OPEN` and a stream's `ERR_STREAM_IDLE`: caught, the transaction commits without that call.
- Any later call in a rollback-only transaction, `lock()` and a nested `transaction()` included, throws `TransactionRolledBackError` at once and sends nothing (`stream()` throws when called). Calls already running (`Promise.all`) are not stopped.
- The callback caught the error and returned → nothing is committed; `transaction()` throws `TransactionRolledBackError` with the first error as `cause`. `cause` is a `DriverException` for MikroORM em-based methods, the raw driver / input / strategy error for `stream()`, `bulkInsert()` and all Knex methods; for `lock()`, a `LockNotGrantedError` when it was refused, else the raw driver error.
- A failed nested transaction (savepoint) does not make the outer one rollback-only. On SQL Server the scope then checks `select @@trancount`; 0 (or a failed check) makes the outer one rollback-only too (1205, 245, 3998, and 4815 of a BulkLoad end the whole transaction).
- Knex on SQL Server: a pooled connection on which other code left a transaction open (a plain `knex.transaction()` with parallel calls of which one fails) is not used by `scope.transaction()`, streams and BulkLoad; the pool replaces it (4.1). A single call outside a transaction is not protected: it can report success and never be committed. Await the calls of a plain `knex.transaction()` one after another, or use the scope.
- `transaction()` rejected → nothing is saved, except: connection lost during the commit, or a MikroORM subscriber that throws in `afterTransactionCommit` (all is saved). Subscribers must catch their own errors: one that throws in `afterTransactionStart` or `beforeTransactionRollback` keeps the connection for ever.
- Two MikroORM instances in one process: a `contextName` for each, or calls for one database run in the transaction of the other.
- Not covered: raw queries (`scope.getConnection()`, `em.execute()`, `getKysely()`; sent even in a rollback-only transaction), queries a repository subclass sends itself, a transaction the toolkit did not open: a custom `IConnectionScope` with its own transaction, or `orm.em.transactional()` called directly (Mikro calls, `bulkInsert()` included, run in it, but no rollback-only, open streams do not end with it, no SQL Server check). `knex.transaction()` called directly: every `KnexRepository` call runs outside it (`KnexConnectionScope` returns the base knex), as in 3.x.

Rules for code inside `scope.transaction()` (details and examples: `docs/transactions.md`, `docs/streams.md`, `docs/bulk-insert.md`):

- Let a database error propagate or rethrow it; to go on after an error, run the step in a nested `scope.transaction()` and catch outside it.
- Never call `commit()` / `rollback()` on what `scope.getConnection()` returns: return from the callback to commit, throw from it to roll back.
- No parallel repository or `lock()` calls (`Promise.all` / `allSettled` / `any` / `race`), and await every call. Parallel reads are safe but gain nothing (`listWithPagination` runs `findAll` and `count` in parallel).
- `KnexConnectionScope` on SQL Server (4.1) keeps the calls of a transaction, raw ones included, on its own connection, one after another (except `bulkInsert()`, which fails when another call runs). Callback returns: running and waiting statements are finished and committed; the rest of a call with several statements is refused with `This transaction has ended, so this call was not sent`: after `updateOne()` / `updateById()` the transaction rolls back, after a large `insertMany()` it can commit without some or all of its rows; open raw knex streams are cancelled. Nest with `scope.transaction()`, never with `getConnection().transaction()`. Callback throws, or a nested transaction fails: the running call is cancelled and its promise rejects (unhandled, that ends the process); waiting calls of the failed level are not sent. A call after the connection closed or the server ended the transaction rejects with `... so this call was not sent`. Never run outer calls, or a second nested transaction, in parallel with a nested transaction: they are rolled back with it, although they resolved.
- While a `stream()` of a transaction is open (from the call that makes it until it is read to its end or stopped, also when unread or empty), every other call of that transaction is refused at once with code `ERR_STREAM_OPEN` (4.1): repository methods, `bulkInsert()` (also of that stream), `lock()`, a second stream, a nested `scope.transaction()`. An outer stream is refused while a nested transaction is open. Do counts and other reads before the stream, writes after it; for "read a row, change something" read into an array first or use one set-based statement. A refused call sends nothing and does not make the transaction rollback-only, except when the same call had already written something. After `break` on a wrapper of the stream (`pipeline(rows, transform, cb)`, `rows.map()`) call `rows.destroy()` before the next call: Node ends the inner stream later. Raw queries are refused only with Knex on SQL Server; elsewhere they run unseen between the rows, and on PostgreSQL a failing one loses the whole transaction.
- A stream stopped early ends its query before the next call and the commit (4.1; exception: `knex.raw()` on SQL Server is read to its end, unless the callback throws). Every stream ends with the callback: never return one from `scope.transaction()`. On MySQL and SQLite `repository.stream()` still uses the library's stream: an early stop in a transaction reads the other rows.
- `bulkInsert()` destroys the stream it was given when it fails; build that stream with `pipeline()`, not `.pipe()`. On SQL Server pass `KnexRepository.stream()`, not a raw `knex(...).stream()`: after a raw one is destroyed, the next query can hang. In a transaction it cannot take a stream of that same transaction (`ERR_STREAM_OPEN`): read the rows into an array first, or use `INSERT … SELECT`. While it runs in a transaction (both repositories, every database), every other call of that transaction is refused with code `ERR_BULK_INSERT_OPEN` (4.1), a lookup by its own source included: read lookups into a `Map` before the insert. Not refused, both wait for each other until the idle limit: raw `scope.getConnection()` queries in the source, a transform already flowing before the call, a source of an outer or nested transaction. So make the source inside the call and let it query nothing. To copy many rows, open `scope.stream(query)` BEFORE `scope.transaction()` (a connection of its own, pool of two or more, does not see uncommitted changes), pass it through `pipeline(rows, transform, cb)` to `bulkInsert()` inside, and call `rows.destroy()` in `finally`. The toolkit never takes a second connection by itself. When the source gives no row for `idleMs` (`bulkInsert(rows, { idleMs })` of both repositories, not in `IRepository`; default 5 minutes, the first row included), the insert fails with `ERR_STREAM_IDLE`; let it leave the callback, because a caught one rolls the transaction back only when rows had been sent. Knex on SQL Server: the driver's request timeout (15 s by default) counts the whole load and comes first with `ETIMEOUT`; for a slow source also pass `new MssqlBulkInsertStrategy({ timeout: 0 })`. Outside a transaction, `bulkInsert(repo.stream())` needs two pool connections.
- Retry deadlocks and serialization failures by running the outermost transaction again when `isDeadlock(error)` is true; build the written data again on each attempt.
- Do HTTP calls, e-mails and queue messages after the transaction resolved.
- Limit the wait for a row: PostgreSQL waits for ever by default, also after a granted `scope.lock()`. Set `lock_timeout` (ms) where the service connects: Knex `connection: { options: '-c lock_timeout=5000' }`, MikroORM `driverOptions: { lock_timeout: 5000 }`. It counts for each wait, not for the transaction, and also for MikroORM migrations. PgBouncer refuses it as a startup parameter: use `alter role ... set lock_timeout` there. `lock()` keeps its own `waitMs`; `set local lock_timeout = 0` as first query lifts it for one transaction. Recognize the error with `isLockTimeout(error)` (4.5) outside the transaction. SQL Server has no such setting, and `set lock_timeout` sent as a query lasts only for that query: the driver's request timeout is the limit. There is no option of `scope.transaction()` for it, on purpose (`docs/adr/0008-lock-waits-are-limited-by-the-connection.md`).
- SQL Server: keep XACT_ABORT OFF; set session options through the driver options (`driverOptions`), never with a `SET` query.

**Named lock (4.1).** Both scopes implement `ITransactionLock`, on PostgreSQL and SQL Server only (other databases: throws). Use it for "read, decide, write" that a unique index cannot protect.

```ts
interface ITransactionLock {
  lock(name: string, options: { waitMs: number; mode?: 'exclusive' | 'shared' }): Promise<void>
}

await scope.transaction(async () => {
  await scope.lock(`team_owners:${teamId}`, { waitMs: 5000 }) // before the first read it protects
  // read, decide, write
})
```

- Held until the outermost transaction ends, or until the nested transaction that took it rolls back. No `unlock()`. Outside `scope.transaction()` it throws.
- `waitMs`: integer, 0 = do not wait; limits only the wait for this lock, not the writes after it. `mode`: default `'exclusive'`. `name`: 1 to 255 characters, compared exactly (SQL Server ignores spaces at the end). Do not go from shared to exclusive on one lock in a transaction (deadlock).
- Not granted → `LockNotGrantedError` (`lockName`, `reason: 'timeout' | 'deadlock'`; `'deadlock'` only on SQL Server, PostgreSQL raises `40P01`). Other database errors arrive unchanged.
- Any error of `lock()` makes the transaction rollback-only, except a refusal with `ERR_STREAM_OPEN` / `ERR_BULK_INSERT_OPEN`: caught, the transaction commits without the lock. To retry or go on without the lock: `await scope.transaction(() => scope.lock(...))` nested, catch outside it; the lock survives the nested commit.
- PostgreSQL: throws in `repeatable read` and `serializable` (reads after the wait would be stale). SQL Server: all levels. Keep `waitMs` below the driver's request timeout (SQL Server) and `statement_timeout` (PostgreSQL).
- Several locks: one fixed order, one after another.
- `lock()` is not in `IConnectionScope`: type the scope as `IConnectionScope & ITransactionLock`; a custom scope delegates to the scope that opened the transaction.

**Database errors (4.1),** root entry, PostgreSQL and SQL Server, the same for MikroORM, Knex and Kysely errors:

```ts
isUniqueViolation(error: unknown, constraint?: string): boolean      // 23505 | 2601, 2627
isForeignKeyViolation(error: unknown, constraint?: string): boolean  // 23503, 23001 | 547 that is not a CHECK
isDeadlock(error: unknown): boolean                                  // 40P01, 40001 | 1205, LockNotGrantedError 'deadlock'
isLockTimeout(error: unknown): boolean                               // (4.5) 55P03 | 1222, LockNotGrantedError 'timeout'; not ETIMEOUT of tedious
```

- They look inside `TransactionRolledBackError`, `LockNotGrantedError`, arrays and `AggregateError`, not inside any other `cause`. Other databases and other values: `false`, never a throw. Rethrow on `false`.
- They recognize `Error` objects only. In a test double reject with `Object.assign(new Error('duplicate'), { code: '23505' })`; a plain object `{ code: '23505' }` gives `false`.

**Complex reads** (joins, grouping, window functions): a class that takes `MikroConnectionScope` and builds the query on `(scope.getConnection() as unknown as EntityManager).getKysely<IDatabase>()` in each call, so it runs in the open transaction. `EntityManager` comes from the driver package (`@mikro-orm/postgresql` / `@mikro-orm/mssql`), because the one of `@mikro-orm/core` has no `getKysely()`. `KnexConnectionScope.getConnection()` needs no cast. Apply a `Condition` with `registry.getSerializer<KyselyConditionApplier>(AdapterType.KYSELY).serialize(condition)(query)`. Example: `docs/complex-reads.md`.

**Stream one query (4.1),** on both scope classes, PostgreSQL and SQL Server only; not in `IConnectionScope`, so type the scope as the class or as `Pick<MikroConnectionScope, 'getConnection' | 'stream'>`:

```ts
// query: a Kysely select or raw sql`...` (MikroConnectionScope), a Knex select or raw() (KnexConnectionScope); not run yet
stream<R>(query, options?: { idleMs?: number }): Promise<Readable & AsyncIterable<R>>
```

- Resolves at the first row; an error before it rejects the call, a later one destroys the stream. Read with `for await` or `pipeline()`, never `.pipe()` or bare `on('data')` (they do not learn of a failure).
- Needs no transaction: it holds one pool connection until it ends, fails, is stopped, or nobody takes a row for `idleMs` (default 5 minutes, code `ERR_STREAM_IDLE`). A service may return it to the controller. `repository.stream(payload, { idleMs })` reads the same way. The type of the options, `IRowStreamOptions`, comes from the root, `/knex` and `/mikro`.
- Report whose parts must agree: in `scope.transaction()` (`repeatable read` on PostgreSQL, `serializable` on SQL Server) write all parts to a file, send the file after the transaction. Never send the HTTP answer inside the transaction. MikroORM: `count()` and `findAll()` apply the filters of the entity, `repository.stream()` and `scope.stream()` do not. Put these filters into the `condition` or the query of every part, else the total is lower than the number of rows, and the report can show deleted rows or those of another tenant.
- One select only, never a text that writes: outside a transaction, an early stop undoes the write without an error (`knex.raw()` on SQL Server). (PostgreSQL can lose the rows of a second statement without an error). MikroORM on SQL Server: no second statement, `for json` / `for xml` / `into` / `declare`, at most 2094 parameters, no column named `ROWSTAT` (lost without an error), and the stream shows no single moment: a row whose sort value changes meanwhile can be missing or come twice (use a `serializable` transaction when every row must come once). Kysely plugins added to the query do not change the rows. `.timeout()` / `.options()` of a Knex query are ignored.
- MikroORM on SQL Server: in a Kysely query give a time as text, not as `Date`. Kysely sends a `Date` as `datetime` (up to 2 ms off), so a comparison with `datetime2` can miss rows. On PostgreSQL the same holds for a `timestamp` column in a process outside UTC: MikroORM stores UTC, Kysely sends the clock of the process. Give `date.toISOString()`; `timestamptz` is not affected. This includes a `Date` in a `Condition` that you apply to your own query. `repository.stream()` finds the rows of `findAll()` (4.1). A row for which the mapper returns nothing is left out of `repository.stream()` without an error.
- Knex on SQL Server with READ_COMMITTED_SNAPSHOT OFF: a resting reader keeps some rows locked.

---

## 3. Bulk insert strategies

Two parallel families. Pick the one matching the repository:

| Repository | Strategy family | Resolver |
|---|---|---|
| `KnexRepository` | `IBulkInsertStrategy<Knex>` (Knex package) | `resolveBulkInsertStrategy(knex)` |
| `MikroRepository` | `IMikroBulkInsertStrategy` (Kysely) | `resolveMikroBulkInsertStrategy(deps)` |

Both repositories use COPY on PostgreSQL without configuration, and Knex uses BulkLoad on SQL Server. For BulkLoad with MikroORM add one line to the configuration of MikroORM; without it, or with it from another installed copy of the toolkit, the rows go in batches (one warning per process). It does nothing on another database:

```ts
import { allowBulkLoad } from '@cleverjs/toolkit/mikro'
MikroORM.init({ /* ... */ onCreateConnection: allowBulkLoad })
// with an own hook: onCreateConnection: async (connection) => { await allowBulkLoad(connection); /* own code */ }
```

**The rows are ready:** the repository hook `beforeInsert` and the mapper prepare them, `bulkInsert()` only writes them.

- Mikro: no `beforeCreate`, `onCreate`, entity `default` or custom type of your own runs. The types that MikroORM brings (`string[]`, enum arrays, JSON, `trim` / `lowercase` of a text) are stored as `insertMany()` stores them (4.1), but on SQL Server an array with an object, `Date`, `Buffer` or array in it is refused (`ERR_BULK_INSERT_FIELDS`): declare the property as `json`. On PostgreSQL an item that the enum of an array does not have is stored without an error (`insertMany()` refuses it). A `tsvector` column gets other content than with `insertMany()`. Put `createdBy` and the like into `beforeInsert`, which runs for each row in the async context of the call. A custom type that encrypts or hashes a field does not run either: the value is stored as given, without an error (4.0 too). Encrypt in the mapper or the hook instead of in a type, or use `insertMany()`.
- One table is filled. Relation: insert the parents first and give their keys (`{ user: 1 }`). Never give a related object, a loaded one included: into a text key it can be stored as JSON text without an error. With `mapToPk: true` on a relation over one column, `insertMany()` of Mikro takes the plain key too, so one mapper serves both. Without it, `insertMany()` needs `ref()` and fails for a plain key when the mapper creates the entity object.
- Mikro (4.1): an empty collection is left out, one with items makes the insert fail. A plain field and a relation on one column: the plain field is stored, the relation only where the field has no value. A relation over several columns: give a plain field for each column, they are stored whatever the relation holds. When one has no value or does not exist, a key in the relation is refused (`ERR_BULK_INSERT_FIELDS`).
- Knex on SQL Server, and Mikro with a `factory`: give a time as `Date`, not as text. BulkLoad reads a text without a zone in the time zone of the process.
- One type for a field in all rows. In batches on SQL Server, a number beside a text changes the text (`1` and `'007'` → `7`).
- A field that no row has, `undefined`, and with Mikro `null` for an autoincrement key: the default of the database. Any other `null` stays `NULL`.
- `Date`, `Buffer`, `bigint`, arrays, and objects for JSON columns are encoded; `FallbackBulkInsertStrategy` of Knex does not encode them, so `JSON.stringify()` an array for a JSON column there, and `String()` a `bigint` on SQL Server. A `Date`: Mikro as `insert()` stores it; Knex with COPY in the time zone of the process.
- What the database refuses is its own error. Two kinds name the column. BulkLoad of Knex, or with a `factory`: a value that the driver refuses, `Column "price": Invalid number.`, without a `number`. Any BulkLoad: a too long text, with 4815 on the `cause` (Mikro: only above 4,000 characters, below that 2628 of the server). The toolkit does not switch to another way because of a table or a value. Mikro goes in batches only when that strategy is configured, a BulkLoad with a `factory` runs inside a transaction, the database has no fast way, `pg` or `pg-copy-streams` is missing, or `allowBulkLoad` is not set (the last two with one warning per process; Knex throws without the packages).
- BulkLoad runs no `INSERT` trigger, and checks no foreign key and no `CHECK` (they become not trusted). Nor does it run the `INSTEAD OF` trigger of a view: the rows go straight into the table behind it. `bulkOptions: { checkConstraints: true, fireTriggers: true }` turns the checks and the triggers on, also the one of a view; the load is slower. In a transaction, `throw` in such a trigger keeps the connection and loses the whole transaction, also from a nested one; `rollback transaction` also closes the connection. Without these options such a table needs the right `ALTER` (else 5304).
- BulkLoad writes no identity column: Mikro refuses a given id with `ERR_BULK_INSERT_FIELDS`; Knex, and Mikro with a `factory`, leave identity and computed columns out without an error. COPY stores a given id.
- BulkLoad of Knex, or with a `factory`: a field for a column of the type `xml`, `geography`, `hierarchyid`, `sql_variant` or `rowversion` fails (`Unsupported MSSQL column type for bulk insert`). A column of such a type that the rows do not have is fine.
- COPY ignores a rule (`CREATE RULE`) without an error. PostgreSQL refuses COPY into a view without an `INSTEAD OF INSERT` trigger (42809), and into a table with row level security for a role that the policies count for (0A000). For these use `insertMany()` or `bulkInsertStrategy: new KyselyChunkedBulkInsertStrategy()` (Knex: `new FallbackBulkInsertStrategy()`).
- An SQL fragment as a value fails: `raw()` of MikroORM always, `sql` of Kysely and `knex.raw()` with COPY and BulkLoad.
- Mikro with BulkLoad: the messages of SQL Server errors 245 and 2628 (text too long) can show the value; `number` is on the error itself. Knex: 4815, with `number` on the `cause`.
- The columns of the table are read once per table and repository, on the connection of the insert, and not again. Create a new repository after changing them (SQL Server: or `cacheSchema: false`).
- Mikro: `bulkInsert()` and `stream()` find the schema as MikroORM does: the one of the entity, else of the `EntityManager`, else of the configuration. Exception: an entity that names the default schema (`public`). `insert()` leaves the name out, COPY and `stream()` use it, so they differ when `search_path` finds a table of that name in another schema first.

**All rows of one `bulkInsert()` must have the same fields** (4.1), on every database and with every strategy, your own included. The repository compares them after the hook and the mapper. A later row with a field too many or too few: the insert fails with code `ERR_BULK_INSERT_FIELDS`, and the message names the row and the field. A row for which the mapper returns nothing is an error too.

- `[{ a: 1, b: 2 }, { a: 3 }]` is refused; `[{ a: 1, b: 2 }, { a: 3, b: null }]` is saved. The key counts, not the value: `{ a: 3, b: undefined }` has the field `b`. The order does not matter.
- BulkLoad takes `undefined` for a column with a default only in every row, and refuses a mix with values or `null` (same code). `bulkOptions: { keepNulls: false }` turns `null` and `undefined` into the default. An own `inspector` should set `hasDefault`; a column without it is treated as one with a default.
- Knex: a field that is no column of the table fails at the first row. Mikro ignores a field the entity does not have, as `insert()` does.

### 3.1 KnexRepository side (`IBulkInsertStrategy`)

```ts
interface IBulkInsertStrategy<TConnection = unknown> {
  execute<T>(
    connection: TConnection,
    stream: PassThrough & AsyncIterable<T>,
    options: { table: string; objectToDBmapping: Record<string, string> }
  ): Promise<number>
}
```

| Strategy | Mechanism |
|---|---|
| `PostgresBulkInsertStrategy` | PostgreSQL `COPY ... FROM STDIN` (tab-delimited, sent in pieces of about 64 KB). |
| `MssqlBulkInsertStrategy` | SQL Server TDS `BulkLoad` (BCP) via tedious. Schema auto-discovered from `sys.columns`, cached per table. |
| `FallbackBulkInsertStrategy` | Batched `INSERT` (default batch 1000). Any DB. Like `KyselyChunkedBulkInsertStrategy`, it lowers the batch, an explicit `batchSize` too, to what the database takes (SQL Server: 500 parameters, because larger statements are slower). |

```ts
function resolveBulkInsertStrategy(knex: Knex): IBulkInsertStrategy<Knex>
// 'pg' / 'postgresql' → PostgresBulkInsertStrategy
// 'mssql' / 'tedious' → MssqlBulkInsertStrategy
// everything else     → FallbackBulkInsertStrategy
```

`KnexRepository.bulkInsert()` resolves automatically; override via `IKnexRepositoryConfig.bulkInsertStrategy`.

**Transaction semantics** — inside `scope.transaction()` knex hands the strategy the transaction's *pinned* connection (`acquireConnection()` returns that single connection; `releaseConnection()` is a no-op), so `COPY` / `BulkLoad` run on the transaction's own session and commit/roll back **atomically** with it — there is no separate auto-committing connection. A `bulkInsert()` error after its first row was read (input stream, hook or mapper on a later row, strategy) makes the transaction rollback-only; an error before anything is sent does not. Caveat: a transaction pins one connection, so never run `bulkInsert()` concurrently with other repo calls in the same transaction (await sequentially): the call that comes after the insert is refused with `ERR_BULK_INSERT_OPEN`, and an insert that comes after another running call waits on PostgreSQL and can fail on SQL Server. MSSQL: a failed `BulkLoad` marks a *pooled* connection as broken and closes it, so the pool replaces it and the next call works, but a *transaction-pinned* connection is left open for the transaction's rollback to clean up: `bulkInsert()` rejects once the server has ended the load, and closes the connection only when the server does not answer for 15 s (or `timeout`, if longer).

### 3.2 MikroRepository side (`IMikroBulkInsertStrategy`)

`MikroRepository.bulkInsert()` resolves automatically; override via `IMikroRepositoryConfig.bulkInsertStrategy`. COPY and BulkLoad run on the connection Kysely holds, also inside a transaction.

```ts
interface IMikroBulkInsertStrategy {
  execute(ctx: IMikroBulkInsertContext): Promise<number>
}

interface IMikroBulkInsertContext {
  kysely: Kysely<any>          // bound to current scope (transactional in `scope.transaction()`)
  isInTransaction: boolean     // strategies use this to choose fallback
  table: string
  stream: PassThrough & AsyncIterable<Record<string, unknown>>  // post-mapper, keyed by entity props
  objectToDBmapping: Record<string, string>                     // entity prop → DB column
  valueAsSent?: (field: string, value: unknown) => unknown      // encodes a Date, JSON and a generated key; pass it on with the rest
}
```

An own strategy can hand its rows to one of the toolkit, also with another target or its own transaction: `strategy.execute({ ...ctx, table: 'staging' })`, `strategy.execute({ ...ctx, kysely: trx })`. A context whose `kysely` is a transaction runs in it, whatever `isInTransaction` says. Outside a transaction, BulkLoad with a `factory` writes through it and COPY with a `pool` through that pool, whatever `kysely` says.

| Strategy | Mechanism | Resources |
|---|---|---|
| `KyselyChunkedBulkInsertStrategy` | Multi-row INSERT in batches (default on other databases). Participates in MikroORM transactions. | none |
| `PostgresCopyBulkInsertStrategy` | Streaming `COPY ... FROM STDIN` via `pg-copy-streams` (default on PostgreSQL). Participates in MikroORM transactions. | none; `pool: pg.Pool` optional, used only outside a transaction |
| `MssqlBulkLoadBulkInsertStrategy` | TDS `BulkLoad` (BCP) via tedious (default on SQL Server). Participates in MikroORM transactions. | `onCreateConnection: allowBulkLoad` in MikroORM; `factory` optional, used only outside a transaction |

```ts
function resolveMikroBulkInsertStrategy(deps: {
  kysely: Kysely<any>                       // pass em.getKysely()
  dialect?: 'postgres' | 'mssql' | 'mysql' | 'sqlite' | 'unknown'  // override auto-detect
  pgPool?: IPgPoolLike                      // optional pool for COPY outside a transaction
  mssqlFactory?: ITediousConnectionFactory  // optional own connections for BulkLoad outside a transaction
  fallbackBatchSize?: number
}): IMikroBulkInsertStrategy
```

Selection rules:
- `postgres` → `PostgresCopyBulkInsertStrategy`
- `mssql` → `MssqlBulkLoadBulkInsertStrategy`
- everything else → `KyselyChunkedBulkInsertStrategy`

`detectKyselyDialect(kysely)` is exported separately if you need just the dialect; it reads `kysely.getExecutor().adapter.constructor.name`.

**Transaction semantics** — all three strategies run on the connection of the transaction. Only a `MssqlBulkLoadBulkInsertStrategy` with a `factory` cannot, because its connection is another one. When `ctx.isInTransaction` is true (`MikroRepository` sets it from `em.isInTransaction()`, so inside `scope.transaction()` or any MikroORM transaction the repository's EntityManager is in) it falls back to `KyselyChunkedBulkInsertStrategy`, so commit/rollback still work — just slower than the native path. Pass `fallbackInTransaction: false` to the strategy options to throw instead. A `bulkInsert()` error inside a transaction after its first row was read (input stream, hook or mapper on a later row, strategy) makes the transaction rollback-only; an error before anything is sent does not.

### PostgresCopyBulkInsertStrategy

```ts
new PostgresCopyBulkInsertStrategy({    // all options are optional
  pool?: IPgPoolLike,                   // a pool for COPY outside a transaction; default: MikroORM's own
  fallbackInTransaction?: boolean,      // no effect since 4.1: COPY runs in the transaction
  fallbackBatchSize?: number,           // batch size without the packages for COPY, default 1000
})
```

The COPY text is the same as on the knex side: `\t` delimiter, every text quoted, `bytea` as hex.

### MssqlBulkLoadBulkInsertStrategy

```ts
new MssqlBulkLoadBulkInsertStrategy({    // all options are optional
  timeout?: number,                     // ms for the whole load, 0: no limit; default: requestTimeout of the connection (MikroORM: 60 s)
  bulkOptions?: { checkConstraints?, fireTriggers?, keepNulls?, lockTable?, order? },  // keepNulls: default true (4.1)
  cacheSchema?: boolean,                // default true
  fallbackBatchSize?: number,           // batch size without allowBulkLoad, default 1000
  factory?: ITediousConnectionFactory,  // own connections outside a transaction; default: those of MikroORM
  inspector?: IMssqlSchemaInspector,    // only with factory; default: KyselyMssqlSchemaInspector(ctx.kysely)
  fallbackInTransaction?: boolean,      // only with factory; default true
})

interface ITediousConnectionFactory {
  acquire(): Promise<ITediousConnection>
  release(conn: ITediousConnection, err?: unknown): void | Promise<void>  // err is non-null on BulkLoad failure
}
```

A "fresh connection per call" factory is fine; the strategy passes a non-null `err` to `release()` when the BulkLoad fails so the caller can drop the connection rather than return it to a pool.

With a `factory` the behavior matches the knex-side `MssqlBulkInsertStrategy`:
- Identity / computed columns silently dropped from `objectToDBmapping`.
- Case-insensitive column matching, and the exact name decides between two columns that differ only in case; canonical schema-cased name sent to BulkLoad.
- Empty streams short-circuit (peek before acquire).
- Connection error is handed back to `factory.release(conn, err)` so the caller can poison it.
- Value coercion: `Buffer` / `ArrayBuffer` views pass through; plain objects → `JSON.stringify`; `Date` passes through, with milliseconds also in `datetime2`, `datetimeoffset` and `time`; missing keys → `null`, or the default as described under "All rows of one `bulkInsert()`" above.
- Schema-qualified names supported (`dbo.MyTable`, `[dbo].[MyTable]`); `OBJECT_ID()` resolution failures throw with a clear message.

### KyselyMssqlSchemaInspector

Standalone reusable inspector. Runs the same query of `sys.columns` as the knex inspector, but through Kysely. A name without a schema is the table that a statement of the same connection uses:

```ts
new KyselyMssqlSchemaInspector(kysely).inspect('dbo.MyTable')
// → IMssqlColumnDescriptor[]
```

---

## 4. Cloner (deep clone)

Facade with pluggable strategy. Construct with a strategy or use the shared singleton.

```ts
class Cloner {
  constructor(cloner?: ICloner)               // default: StructuredCloner
  static getInstance(): Cloner                // shared instance (StructuredCloner)
  static isCloneable(obj: unknown): boolean   // false for streams, WeakMap, WeakSet, functions
  /** @deprecated — construct `new Cloner(strategy)` instead of mutating the shared instance */
  setCloner(cloner: ICloner): void
  clone<T>(data: T): T                        // branded ICloneable.clone() if present, else strategy
}

interface ICloner { clone<T>(data: T): T }

const CLONEABLE: unique symbol               // Symbol.for('@cleverjs/toolkit:cloneable')
interface ICloneable {
  readonly [CLONEABLE]: true                 // explicit opt-in brand — a bare clone() method is not detected
  clone(nextData?: any): this
}
```

Built-in strategies (all exported):
- **`StructuredCloner`** (default) — uses native `structuredClone()`.
- **`JSONCloner`** — `JSON.parse(JSON.stringify())` with Date/Buffer restoration.

---

## 5. Paginator

```ts
class Paginator {
  constructor(options?: { page?: number; perPage?: number; skipTotal?: boolean })
  // page defaults to 1 (1-indexed), perPage defaults to 10; values below 1 become 1
  // throws RangeError, code 'ERR_PAGE_OUT_OF_RANGE', when perPage or the offset is no safe integer: NaN, 1e18, fractions (4.5)

  getPage(): number
  getPerPage(): number
  getLimit(): number           // alias for getPerPage()
  getOffset(): number          // perPage * (page - 1)
  getTotal(): number
  setTotal(total: number): void
  isSkipTotal(): boolean
  getPageCount(): number       // ceil(total / perPage)
}
```

Check `page` and `perPage` of a request before the constructor and answer 400 yourself: uncaught, its error becomes a 500, and it sets no upper limit for `perPage`.

---

## 6. listWithPagination helper

Runs `findAll` and `count` in parallel, sets paginator total automatically.

```ts
async function listWithPagination<DomainEntity>(
  repository: IRepository<DomainEntity>,
  paginator: Paginator,
  condition?: Condition,
  sort?: ISort
): Promise<{ items: DomainEntity[]; total: number }>
```

Skips `count` call when `paginator.getTotal() > 0` or `paginator.isSkipTotal()`. When the count is skipped, a total cached on the paginator (from a previous call) is returned and preserved; `-1` is returned only when the total is genuinely unknown (`skipTotal`).

---

## 7. Utility functions

### Object helpers (`@cleverjs/toolkit` and `@cleverjs/toolkit/objects`)

```ts
removeNullish<T>(obj: T): Partial<T>         // strips null and undefined values
removeUndefined<T>(obj: T): Partial<T>       // strips only undefined (keeps null)
getKeyByValue<T>(enumObj: T, value): keyof T | null  // reverse enum lookup
isEmptyObject(obj): boolean                   // recursive; { a: null } → true; class instances (Date, Map, ...) inside it are opaque values → non-empty
isPlainObject(value): boolean                 // false for arrays, null and class instances
intersect(setA: Set, setB: Set): Set          // set intersection
```

### Type guards

```ts
isInstanceOf<T>(obj, condition: string | ((o) => boolean)): obj is T
isInstanceOfByCondition<T>(obj, condition: (o) => boolean): obj is T
isExactInstanceOf<T>(e, cls: TClass<T>): e is T   // instanceof + constructor check
```

### Converters

```ts
convertToBoolean(v: any): boolean
// null/undefined → false
// boolean → identity
// number → 0 false, 1 true (else throws)
// string (case-insensitive) → 'yes'/'y'/'true'/'t'/'1' → true;
//   'no'/'n'/'false'/'f'/'0'/'null'/'undefined' → false; else throws
```

### Streams (`@cleverjs/toolkit/streams`; `peekAndReplayStream` also from the root)

```ts
async function writeRow(stream: Writable, row: unknown, options?: { idleMs?: number }): Promise<void>
// Writes one row, resolves when the next one may be written (waits for 'drain').
// Rejects with code ERR_STREAM_IDLE when the stream takes no row for idleMs (default 5 minutes).
// Rejects when the stream is closed, ended or failed, before or during the wait: the stream's own error,
//   or code ERR_STREAM_PREMATURE_CLOSE / ERR_STREAM_WRITE_AFTER_END.
// Never ends or destroys the stream; the stream still needs an 'error' listener.
// Use it instead of once('drain'), which waits for ever when the stream is closed.
// Join the stream to its consumer with pipeline(), never .pipe(): .pipe() does not close the stream when the
//   consumer leaves, and writeRow() then ends only with the idle limit. The same on a stream made with
//   emitClose: false, and on an HTTP/2 compatibility response whose client left between two rows.
// To move a whole iterable or stream, use pipeline() of node:stream/promises instead.

async function peekAndReplayStream<T>(
  originalStream: Readable
): Promise<{ first: T; replayStream: PassThrough }>
// Reads first chunk, returns it + full replay stream (including that chunk).
// Throws 'Stream is empty' or 'Stream does not support async iteration'.

// The rest of this block: 4.2
function readLines(
  source: Readable,
  options: { lineBytes: number; totalBytes: number; drainOnStop?: boolean; idleMs?: number }
): AsyncGenerator<string>
// UTF-8 lines without '\n' or '\r\n'; empty lines come as ''; a last line needs no line feed. Bytes or strings.
// Rejects with code ERR_LINE_TOO_LONG (the message names the line, never its content), ERR_SOURCE_TOO_LARGE,
//   ERR_STREAM_IDLE (the source gave nothing for idleMs, default 5 minutes; it is destroyed, so an HTTP client gets no
//   answer and no status), or the error of the source.
// Early stop (break, throw, a limit): destroys the source. drainOnStop: true reads and drops the rest in the background
//   and leaves the source open: use it for an HTTP request, else a client that sends everything first never reads the
//   answer. idleMs and totalBytes limit only the reading. The rest is limited by requestTimeout of the HTTP server
//   (Node.js: 5 minutes; Fastify sets 0, no limit): check it, and make it longer than the slowest upload.
// For clients with 'Connection: close', Node.js closes the connection at response.end(), and a client that is still
//   sending can lose the answer. Refuse in this order (docs/utilities.md, "Answer a client that closes the connection"):
//     response.writeHead(status, { 'Content-Length': Buffer.byteLength(text) }); response.write(text); request.resume()
//     await finished(request, { writable: false, signal: AbortSignal.timeout(30_000) }).catch(() => undefined)
//     response.end() // finished: from node:stream/promises
// Not started = source untouched: create the source inside the generator that reads the lines.

function inBatches<T>(rows: AsyncIterable<T>, size: number): AsyncGenerator<T[]>
// One lookup per batch beside a stream. Outside a transaction only (inside: ERR_STREAM_OPEN); each lookup takes a
//   second pool connection. SQL Server: size below 2000 for `$in`.

class StreamLimit {
  constructor(max: number, options?: { error?: () => Error }) // default error: code ERR_TOO_MANY_STREAMS
  open<T extends Readable>(openStream: () => T): T            // throws when full; place back on 'close'
  openAsync<T extends Readable>(openStream: () => Promise<T>): Promise<T>
  // rejects when full, never throws synchronously; place back on 'close', or when openStream() rejects
  run<T>(work: () => Promise<T>): Promise<T>                  // rejects when full; place back when it settles
}
// Counts only: no queue, no connection. One instance per pool, shared by all exports of the process.
// open(() => repo.stream(payload)), openAsync(() => scope.stream(query)): pass that stream itself, not one built on it,
//   which closes before the connection is back.
// run(): for bulkInsert(). Never run(() => scope.stream(query)): the place is back as soon as the stream is there.
// max: at most half of the pool when each stream needs a second connection (lookups, bulkInsert(repo.stream())),
//   else streams wait for each other's connections.
```

### Type utilities

```ts
type TClass<T = object> = new (...args: any[]) => T
type PropertySchema<T> = { /* data-only keys of T (strips methods) */ }
```

---

## 8. End-to-end usage example

```ts
import { AdapterType, ConditionAdapterRegistry, ConditionBuilder, KnexConditionAdapter } from '@cleverjs/condition-builder'
import { FieldMapper, Paginator, listWithPagination } from '@cleverjs/toolkit'
import { KnexConnectionScope, KnexRepository } from '@cleverjs/toolkit/knex'
import Knex from 'knex'

// 1. Define domain entity
interface User {
  id: number
  email: string
  name: string
}

// 2. Define DB entity (matches table columns)
interface UserRow {
  id: number
  email: string
  full_name: string
}

// 3. Create mapper (only differing fields need listing)
const mapper = new FieldMapper<User, UserRow>({ name: 'full_name' })

// 4. Create scope and repository
const knex = Knex({ client: 'pg', connection: '...' })
const scope = new KnexConnectionScope(knex)
const conditionRegistry = new ConditionAdapterRegistry()
conditionRegistry.register(AdapterType.KNEX, new KnexConditionAdapter({ dialect: 'postgres' }))
const repo = new KnexRepository<UserRow, User, 'id'>(scope, mapper, {
  table: 'users',
  primary: ['id'],
  conditionRegistry,
})

// 5. Query
const condition = ConditionBuilder.create({ email: 'test@example.com' }).build()
const user = await repo.findOne(condition)

// 6. Paginated list
const paginator = new Paginator({ page: 1, perPage: 20 })
const { items, total } = await listWithPagination(repo, paginator, undefined, { id: 'asc' })

// 7. Transaction
await scope.transaction(async () => {
  await repo.insert({ email: 'new@example.com', name: 'New User' })
  await repo.update(condition, { name: 'Updated' })
})
```

---

## Peer dependencies

All optional except `@cleverjs/condition-builder`. Supported: PostgreSQL 17 and later, tested on 18; SQL Server 2019 and later, tested on 2019.

pnpm installs the optional ones too, because GitHub Packages leaves `peerDependenciesMeta` out of its answer. Keep out what the service does not use with `overrides` in `pnpm-workspace.yaml`, such as `"@cleverjs/toolkit>tedious": "-"`, also for `@cleverjs/condition-builder>` (`knex`, or `@mikro-orm/core` and `kysely`). The list for each library and database: `docs/installation.md`, "Keep unused packages out". Never list a package the service uses. `packageExtensions` does not remove what the lockfile already has. A Dockerfile must copy `pnpm-workspace.yaml` too, or the frozen install fails with `ERR_PNPM_LOCKFILE_CONFIG_MISMATCH`.

**Load-time vs. call-time.** The root, `/knex` and `/mikro` need `@cleverjs/condition-builder` to be imported, and `/mikro` also `@mikro-orm/core` and `kysely`. `/objects` and `/streams` need nothing. Driver peers (`tedious`, `pg`, `pg-copy-streams`) are resolved on first use inside the strategy that needs them — so importing `/knex` or `/mikro` never forces a driver you do not use, and a Postgres-only service needs no MSSQL driver. Hitting a driver-backed path without its peer throws `"<feature> requires the optional peer dependency '<pkg>', which is not installed. Install it: pnpm add <pkg>"`.

When adding engine-bound code: load drivers via `loadOptionalPeer(name, feature, () => require(name))` from `src/infrastructure/bulk-insert/shared/optionalPeer.ts`, write type-only peer imports as `import type`, and never re-export an engine's modules from a barrel another engine's entry reaches. `pnpm build && pnpm check:peers` enforces this.

| Dependency | Required for |
|---|---|
| `@cleverjs/condition-builder` (`^3.1.0`; 1.x and 2.x have security faults, 3.0 brings `mysql2` along) | Condition-based queries in repositories. Register `KyselyConditionAdapter` (`AdapterType.KYSELY`) for `MikroRepository.stream()`. **Not optional.** |
| `@mikro-orm/core` (`^7.2.17`) | `MikroRepository`, `MikroConnectionScope`. Keep the driver package (`@mikro-orm/postgresql` / `@mikro-orm/mssql`) on the same version: it brings the kysely the fixes need. With `tedious` 20.0.0 (old `@mikro-orm/mssql`), `stream()` on SQL Server ends the process |
| `@mikro-orm/decorators` | Optional. Only if you choose decorator-based entities instead of the recommended `defineEntity()` from `@mikro-orm/core`. `/legacy` = TS experimental (needs `reflect-metadata`); `/es` = stage-3 standard. |
| `kysely` (`>=0.29.9 <0.30.0`) | Runtime query builder used by MikroORM v7 and by the Mikro-side bulk insert strategies. Required to import `/mikro`. |
| `knex` (`>=3.3.0 <3.4.0`) | `KnexRepository`, `KnexConnectionScope`, knex-side bulk insert strategies |
| `pg`, `pg-copy-streams` | COPY: `PostgresBulkInsertStrategy` (knex, throws without them) / `PostgresCopyBulkInsertStrategy` (Mikro, inserts in batches without them and warns once) |
| `tedious` (`^20.6.0`; older ones have security faults) | MSSQL driver — `MssqlBulkInsertStrategy` (knex) and `MssqlBulkLoadBulkInsertStrategy` (Mikro). Loaded on first MSSQL bulk insert, not at import. |
