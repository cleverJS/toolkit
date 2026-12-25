# @cleverjs/toolkit — AI Reference

> Concise API reference for AI assistants. Read this instead of exploring the source tree.

## Package overview

TypeScript library: generic Repository pattern, bulk insert strategies, connection scoping (transactions), deep cloning, pagination, and object helpers. All ORM/DB peer dependencies are optional for tree-shaking.

**Import paths:**

```ts
// Engine-agnostic core: interfaces, mappers, utilities, IBulkInsertStrategy contract
import { IRepository, IConnectionScope, ITransactionLock, TransactionRolledBackError, LockNotGrantedError, FieldMapper, IdentityMapper, Paginator, ... } from '@cleverjs/toolkit'

// Knex-backed repository, scope, and bulk insert strategies (no load-time peers; drivers loaded on use)
import { KnexRepository, KnexConnectionScope, resolveBulkInsertStrategy, ... } from '@cleverjs/toolkit/knex'

// MikroORM-backed repository, scope, and Kysely-based bulk insert strategies (load-time peers: @mikro-orm/core, kysely)
import { MikroRepository, MikroConnectionScope, resolveMikroBulkInsertStrategy, ... } from '@cleverjs/toolkit/mikro'

// Object helpers only
import { removeNullish, removeUndefined, ... } from '@cleverjs/toolkit/objects'

// Stream helpers only
import { writeRow, peekAndReplayStream } from '@cleverjs/toolkit/streams'
```

> Engine-bound symbols (`KnexRepository`, `MikroRepository`, `KnexConnectionScope`, `MikroConnectionScope`, all concrete bulk-insert strategies) are **not** exported from the root barrel `@cleverjs/toolkit` — import from `/knex` or `/mikro` subpath so peers stay optional.

> CommonJS package. Named imports from ES modules work since 4.1 (`pnpm check:esm` guards it). `@cleverjs/condition-builder` 2.0.0 does not have this yet: from an ES module use its default import.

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
  insertMany<R = any[]>(items: Omit<DomainEntity, PrimaryKey>[]): Promise<R>
  bulkInsert(stream: PassThrough & AsyncIterable<DomainEntity>): Promise<number>
  stream<R>(payload: IFindAllWithSelect): PassThrough & AsyncIterable<R>
}

// TPrimaryKeyPayload = string | number | Date | Record<string, string | number | Date>
```

**Constraints:**
- `findAll` / `findPartial` / `stream`: when `paginator` is provided with `limit > 1`, `sort` is **required** (throws otherwise).
- `findById` / `updateById` / `deleteById`: sugar over `findOne`/`updateOne`/`delete` with an equality condition on `repository.primary`. Scalar for a single-column key; `{ column: value }` (keys = `repository.primary`, DB-side names) for composite keys. Throw on: no primary key configured, nullish id, scalar for composite key, missing/extra/null keys in the object payload — misuse never widens the filter. Helper `buildPrimaryKeyCondition(primary, id)` is exported for custom implementations.
- `updateOne`: throws if zero or more than one entity matches the condition, and (KnexRepository) if the row is deleted between its SELECT and UPDATE — run inside `scope.transaction()` to prevent rather than detect that race.
- `KnexRepository.insert` / `updateOne` use `INSERT/UPDATE ... RETURNING` on PostgreSQL/MSSQL. On dialects without RETURNING (e.g. MySQL) they re-fetch the row with one extra SELECT (by payload PK values, else by `insertId` — trusted only on mysql/mysql2, single-column PK, positive integer). If the row cannot be identified, they throw — configure `primary`.
- SQL Server: `KnexRepository.insertMany` splits an insert above 2098 parameters or 1000 rows into several statements in one transaction. On a table with an insert trigger, `insert` / `insertMany` fail with error 334 (`updateOne` / `updateById` of `KnexRepository` with an update trigger); for `MikroRepository`, set `hasTriggers: true` on the entity.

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

// MikroORM — field mapping
new MikroFieldMapper<User, UserEntity>(UserEntity, { isActive: 'is_active' })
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
  protected getTable(): string         // table name from entity metadata
}

interface IMikroRepositoryConfig<DBEntity extends BaseEntity = any, DomainEntity = any> {
  entityClass: EntityName<DBEntity>
  conditionRegistry: ConditionAdapterRegistry
  hooks?: IRepositoryHooks<DomainEntity>
  /**
   * Bulk insert backend. Defaults to `KyselyChunkedBulkInsertStrategy` (chunked
   * multi-row INSERT via Kysely, transactional). For million-row loads, pass
   * a dialect-specific strategy resolved via `resolveMikroBulkInsertStrategy()`.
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
- Unit tests that mock the EntityManager must provide `fork()`, `getTransactionContext()` and the fork's `getUnitOfWork(false).getIdentityMap()`.
- Subscribers receive the call's fork as `args.em`. Calls on `orm.em` outside `RequestContext` work.

Full list for services upgrading: README, "Migrating from 3.x to 4.0".

**MikroORM 7 setup notes:**

- Recommended entity declaration is `defineEntity({ class, tableName, properties: p => ({...}) })` from `@mikro-orm/core`. No decorators, no `reflect-metadata`, no `experimentalDecorators` / `emitDecoratorMetadata` in tsconfig. Pass the resulting schema to `MikroORM.init({ entities: [...] })`; pass the class to `entityClass`/`MikroIdentityMapper` (the class still carries the metadata).
- Decorators are still supported via the optional `@mikro-orm/decorators` package — `/legacy` (TS experimental, needs `reflect-metadata` + `metadataProvider: ReflectMetadataProvider`) or `/es` (stage-3 standard, explicit `type` annotations required). Install separately if you want them; not needed for `defineEntity`.
- `orm.schema.dropSchema()` / `createSchema()` were renamed to `drop()` / `create()`.
- `em.getKnex()` is **gone**. `em.getKysely()` is the v7 equivalent; the repository wraps it via `getKysely()`.
- To share a `pg.Pool` with the COPY strategy, pass it via `driverOptions: new PostgresDialect({ pool })` to `MikroORM.init`.

### KnexRepository

```ts
class KnexRepository<
  DBEntity extends Record<string, unknown>,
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

Uses `AsyncLocalStorage` internally. Nested `transaction()` calls create savepoints.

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

**Rollback-only (4.0).** A transaction becomes *rollback-only* when a repository call in it fails with a database error, or when `scope.lock()` fails: it can then only roll back. Each `scope.transaction()` call, nested ones included, is its own transaction for this; a call affects the innermost one it runs in. Applies to `MikroConnectionScope` + `MikroRepository` and `KnexConnectionScope` + `KnexRepository`, every repository method including `stream()` and `bulkInsert()`:

- The callback throws → rollback, the same error is rethrown.
- A repository call fails with a database error → its error reaches the caller unchanged, and the innermost transaction becomes rollback-only. Which errors count: MikroORM, all methods but `stream()` / `bulkInsert()`: `DriverException`. Knex, same methods: any error of a query the repository sent, including knex pre-send errors such as `Undefined binding(s)`. `stream()`: any error of its query while rows are read (not the row mapper). `bulkInsert()`: any error once rows are being sent (input stream after its first row, hook or mapper on a later row, the strategy); an error before anything is sent (input stream failing on its first row, hook or mapper on the first row) does not count. Toolkit errors that send nothing (`Entity to update not found`) and mapper / hook errors elsewhere do not count.
- Any later call in a rollback-only transaction, `lock()` and a nested `transaction()` included, throws `TransactionRolledBackError` at once and sends nothing (`stream()` throws when called). Calls already running (`Promise.all`) are not stopped.
- The callback caught the error and returned → nothing is committed; `transaction()` throws `TransactionRolledBackError` with the first error as `cause`. `cause` is a `DriverException` for MikroORM em-based methods, the raw driver / input / strategy error for `stream()`, `bulkInsert()` and all Knex methods; for `lock()`, a `LockNotGrantedError` when it was refused, else the raw driver error.
- A failed nested transaction (savepoint) does not make the outer one rollback-only. On SQL Server the scope then checks `select @@trancount`; 0 (or a failed check) makes the outer one rollback-only too (1205, 245, 3998 end the whole transaction).
- Not covered: raw queries (`scope.getConnection()`, `em.execute()`, `getKysely()`; sent even in a rollback-only transaction), queries a repository subclass sends itself, a transaction the toolkit did not open: a custom `IConnectionScope` with its own transaction, or `orm.em.transactional()` called directly (Mikro calls, `bulkInsert()` included, run in it, but no rollback-only, no stream read-to-end, no SQL Server check). `knex.transaction()` called directly: every `KnexRepository` call runs outside it (`KnexConnectionScope` returns the base knex), as in 3.x.

Rules for code inside `scope.transaction()` (details and examples: README, "Connection Scope (Transactions)"):

- Let a database error propagate or rethrow it; to go on after an error, run the step in a nested `scope.transaction()` and catch outside it.
- No parallel repository or `lock()` calls (`Promise.all` / `allSettled` / `any` / `race`), and await every call. Parallel reads are safe but gain nothing (`listWithPagination` runs `findAll` and `count` in parallel).
- `KnexConnectionScope` on SQL Server (4.1) keeps the calls of a transaction, raw ones included, on its own connection, one after another (except `bulkInsert()`, which fails when another call runs). Callback returns: running and waiting statements are finished and committed; the rest of a call with several statements (`updateOne()`, `updateById()`, a large `insertMany()`) is refused with `This transaction has ended, so this call was not sent`, and the commit can go through without it; open raw knex streams are cancelled. Nest with `scope.transaction()`, never with `getConnection().transaction()`. Callback throws, or a nested transaction fails: the running call is cancelled and its promise rejects (unhandled, that ends the process); waiting calls of the failed level are not sent. A call after the connection closed or the server ended the transaction rejects with `... so this call was not sent`. Never run outer calls in parallel with a nested transaction: they are rolled back with it.
- Do not call other methods of the same transaction while a `stream()` is being read (hangs on large results). A stream stopped early is read to the end before the next call and the commit; a never-read stream only at the commit.
- `bulkInsert()` destroys the stream it was given when it fails; build that stream with `pipeline()`, not `.pipe()`. On SQL Server pass `KnexRepository.stream()`, not a raw `knex(...).stream()`: after a raw one is destroyed, the next query can hang. Outside a transaction, stopping a Knex `stream()` early on SQL Server still receives the remaining rows: limit the query instead.
- Retry deadlocks and serialization failures by running the outermost transaction again when `isDeadlock(error)` is true; build the written data again on each attempt.
- Do HTTP calls, e-mails and queue messages after the transaction resolved.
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
- `waitMs`: integer, 0 = do not wait. `mode`: default `'exclusive'`. `name`: 1 to 255 characters, compared exactly. Do not go from shared to exclusive on one lock in a transaction (deadlock).
- Not granted → `LockNotGrantedError` (`lockName`, `reason: 'timeout' | 'deadlock'`; `'deadlock'` only on SQL Server, PostgreSQL raises `40P01`). Other database errors arrive unchanged.
- Any error of `lock()` makes the transaction rollback-only. To retry or go on without the lock: `await scope.transaction(() => scope.lock(...))` nested, catch outside it; the lock survives the nested commit.
- PostgreSQL: throws in `repeatable read` and `serializable` (reads after the wait would be stale). SQL Server: all levels. Keep `waitMs` below the driver's request timeout (SQL Server) and `statement_timeout` (PostgreSQL).
- Several locks: one fixed order, one after another.
- `lock()` is not in `IConnectionScope`: type the scope as `IConnectionScope & ITransactionLock`; a custom scope delegates to the scope that opened the transaction.

**Database errors (4.1),** root entry, PostgreSQL and SQL Server, the same for MikroORM, Knex and Kysely errors:

```ts
isUniqueViolation(error: unknown, constraint?: string): boolean      // 23505 | 2601, 2627
isForeignKeyViolation(error: unknown, constraint?: string): boolean  // 23503, 23001 | 547 that is not a CHECK
isDeadlock(error: unknown): boolean                                  // 40P01, 40001 | 1205, LockNotGrantedError 'deadlock'
```

- They look inside `TransactionRolledBackError`, `LockNotGrantedError`, arrays and `AggregateError`, not inside any other `cause`. Other databases and other values: `false`, never a throw. Rethrow on `false`.

**Complex reads** (joins, grouping, window functions): a class that takes `IConnectionScope<EntityManager>`, with `EntityManager` from the driver package (`@mikro-orm/postgresql` / `@mikro-orm/mssql`), and builds the query on `scope.getConnection().getKysely<IDatabase>()` in each call, so it runs in the open transaction. Apply a `Condition` with `registry.getSerializer<KyselyConditionApplier>(AdapterType.KYSELY).serialize(condition)(query)`. Creating the scope needs `new MikroConnectionScope(orm.em) as unknown as IConnectionScope<EntityManager> & ITransactionLock`. Example: README, "Complex reads".

---

## 3. Bulk insert strategies

Two parallel families. Pick the one matching the repository:

| Repository | Strategy family | Resolver |
|---|---|---|
| `KnexRepository` | `IBulkInsertStrategy<Knex>` (Knex package) | `resolveBulkInsertStrategy(knex)` |
| `MikroRepository` | `IMikroBulkInsertStrategy` (Kysely + caller-managed driver) | `resolveMikroBulkInsertStrategy(deps)` |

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
| `PostgresBulkInsertStrategy` | PostgreSQL `COPY ... FROM STDIN` (tab-delimited). |
| `MssqlBulkInsertStrategy` | SQL Server TDS `BulkLoad` (BCP) via tedious. Schema auto-discovered from knex's `columnInfo()` + `sys.columns`, cached per table. |
| `FallbackBulkInsertStrategy` | Batched `INSERT` (default batch 1000). Any DB. Like `KyselyChunkedBulkInsertStrategy`, it lowers the batch, an explicit `batchSize` too, to the parameter and row limit of the database (SQL Server: 2098 parameters, 1000 rows). |

```ts
function resolveBulkInsertStrategy(knex: Knex): IBulkInsertStrategy<Knex>
// 'pg' / 'postgresql' → PostgresBulkInsertStrategy
// 'mssql' / 'tedious' → MssqlBulkInsertStrategy
// everything else     → FallbackBulkInsertStrategy
```

`KnexRepository.bulkInsert()` resolves automatically; override via `IKnexRepositoryConfig.bulkInsertStrategy`.

**Transaction semantics** — inside `scope.transaction()` knex hands the strategy the transaction's *pinned* connection (`acquireConnection()` returns that single connection; `releaseConnection()` is a no-op), so `COPY` / `BulkLoad` run on the transaction's own session and commit/roll back **atomically** with it — there is no separate auto-committing connection. A `bulkInsert()` error after its first row was read (input stream, hook or mapper on a later row, strategy) makes the transaction rollback-only; an error before anything is sent does not. Caveat: a transaction pins one connection, so never run `bulkInsert()` concurrently with other repo calls in the same transaction (await sequentially) — concurrent use corrupts the wire protocol. MSSQL: a failed `BulkLoad` marks a *pooled* connection as broken and closes it, so the pool replaces it and the next call works, but a *transaction-pinned* connection is left open for the transaction's rollback to clean up: `bulkInsert()` rejects once the server has ended the load, and closes the connection only when the server does not answer for 15 s (or `timeout`, if longer).

### 3.2 MikroRepository side (`IMikroBulkInsertStrategy`)

MikroORM v7's Kysely manages its own connection pool with hash-private fields — there is no `em.getKnex()` to extract a usable raw connection. Streaming COPY / BulkLoad therefore need a caller-managed driver resource (a `pg.Pool` or a tedious connection factory), typically the same pool MikroORM was initialised with.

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
}
```

| Strategy | Mechanism | Resources |
|---|---|---|
| `KyselyChunkedBulkInsertStrategy` | Chunked multi-row INSERT via Kysely (default). Participates in MikroORM transactions. | none |
| `PostgresCopyBulkInsertStrategy` | Streaming `COPY ... FROM STDIN` via `pg-copy-streams`. | `pool: pg.Pool` |
| `MssqlBulkLoadBulkInsertStrategy` | TDS `BulkLoad` (BCP) via tedious. Schema discovered through Kysely (`KyselyMssqlSchemaInspector`). | `factory: ITediousConnectionFactory` |

```ts
function resolveMikroBulkInsertStrategy(deps: {
  kysely: Kysely<any>                       // pass em.getKysely()
  dialect?: 'postgres' | 'mssql' | 'mysql' | 'sqlite' | 'unknown'  // override auto-detect
  pgPool?: IPgPoolLike                      // PG COPY path
  mssqlFactory?: ITediousConnectionFactory  // MSSQL BulkLoad path
  fallbackBatchSize?: number
}): IMikroBulkInsertStrategy
```

Selection rules:
- `postgres` + `pgPool` → `PostgresCopyBulkInsertStrategy`
- `mssql` + `mssqlFactory` → `MssqlBulkLoadBulkInsertStrategy`
- everything else → `KyselyChunkedBulkInsertStrategy`

`detectKyselyDialect(kysely)` is exported separately if you need just the dialect; it reads `kysely.getExecutor().adapter.constructor.name`.

**Transaction semantics** — `PostgresCopyBulkInsertStrategy` and `MssqlBulkLoadBulkInsertStrategy` cannot run inside a MikroORM transaction (Kysely owns the transactional connection and won't release it externally). When `ctx.isInTransaction` is true (`MikroRepository` sets it from `em.isInTransaction()`, so inside `scope.transaction()` or any MikroORM transaction the repository's EntityManager is in) they transparently fall back to `KyselyChunkedBulkInsertStrategy`, which IS in the transaction, so commit/rollback still work — just slower than the native path. Pass `fallbackInTransaction: false` to the strategy options to throw instead. A `bulkInsert()` error inside a transaction after its first row was read (input stream, hook or mapper on a later row, strategy) makes the transaction rollback-only; an error before anything is sent does not.

### PostgresCopyBulkInsertStrategy

```ts
new PostgresCopyBulkInsertStrategy({
  pool: IPgPoolLike,                    // typically the same pg.Pool MikroORM uses
  fallbackInTransaction?: boolean,      // default true (silent fallback to chunked)
  fallbackBatchSize?: number,           // default 1000
})
```

CSV escaping mirrors the knex-side strategy: `\t` delimiter, JSON-stringified objects, ISO Date strings, `null` for missing keys.

### MssqlBulkLoadBulkInsertStrategy

```ts
new MssqlBulkLoadBulkInsertStrategy({
  factory: ITediousConnectionFactory,   // user-managed tedious connection lifecycle
  inspector?: IMssqlSchemaInspector,    // default: KyselyMssqlSchemaInspector(ctx.kysely)
  timeout?: number,
  bulkOptions?: { checkConstraints?, fireTriggers?, keepNulls?, lockTable?, order? },
  cacheSchema?: boolean,                // default true
  fallbackInTransaction?: boolean,      // default true
  fallbackBatchSize?: number,
})

interface ITediousConnectionFactory {
  acquire(): Promise<ITediousConnection>
  release(conn: ITediousConnection, err?: unknown): void | Promise<void>  // err is non-null on BulkLoad failure
}
```

A "fresh connection per call" factory is fine; the strategy passes a non-null `err` to `release()` when the BulkLoad fails so the caller can drop the connection rather than return it to a pool.

Behavior matches the knex-side `MssqlBulkInsertStrategy`:
- Identity / computed columns silently dropped from `objectToDBmapping`.
- Case-insensitive column matching; canonical schema-cased name sent to BulkLoad.
- Empty streams short-circuit (peek before acquire).
- Connection error is handed back to `factory.release(conn, err)` so the caller can poison it.
- Value coercion: `Buffer` / `ArrayBuffer` views pass through; plain objects → `JSON.stringify`; `Date` passes through; missing keys → `null`.
- Schema-qualified names supported (`dbo.MyTable`, `[dbo].[MyTable]`); `OBJECT_ID()` resolution failures throw with a clear message.

### KyselyMssqlSchemaInspector

Standalone reusable inspector. Runs the same `information_schema.columns` + `sys.columns` queries as the knex inspector, but through Kysely:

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
  // page defaults to 1 (1-indexed), perPage defaults to 10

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
isEmptyObject(obj): boolean                   // recursive; { a: null } → true; class instances (Date, Map, ...) are opaque values → non-empty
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
async function writeRow(stream: Writable, row: unknown): Promise<void>
// Writes one row, resolves when the next one may be written (waits for 'drain').
// Rejects when the stream is closed, ended or failed, before or during the wait: the stream's own error,
//   or code ERR_STREAM_PREMATURE_CLOSE / ERR_STREAM_WRITE_AFTER_END.
// Never ends or destroys the stream; the stream still needs an 'error' listener.
// Use it instead of once('drain'), which waits for ever when the stream is closed.
// Join the stream to its consumer with pipeline(), never .pipe(): .pipe() does not close the stream when the
//   consumer leaves, and writeRow() then waits for ever. It also waits for ever on a stream made with
//   emitClose: false, and on an HTTP/2 compatibility response whose client left between two rows.
// To move a whole iterable or stream, use pipeline() of node:stream/promises instead.

async function peekAndReplayStream<T>(
  originalStream: Readable
): Promise<{ first: T; replayStream: PassThrough }>
// Reads first chunk, returns it + full replay stream (including that chunk).
// Throws 'Stream is empty' or 'Stream does not support async iteration'.
```

### Type utilities

```ts
type TClass<T = object> = new (...args: any[]) => T
type PropertySchema<T> = { /* data-only keys of T (strips methods) */ }
```

---

## 8. End-to-end usage example

```ts
import { Condition, ConditionAdapterRegistry } from '@cleverjs/condition-builder'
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
const repo = new KnexRepository<UserRow, User, 'id'>(scope, mapper, {
  table: 'users',
  primary: ['id'],
  conditionRegistry,
})

// 5. Query
const condition = new Condition({ email: Condition.EQ, value: 'test@example.com' })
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

All optional except `@cleverjs/condition-builder`.

**Load-time vs. call-time.** Only `/mikro` requires peers to import at all: `@mikro-orm/core` and `kysely`. Driver peers (`tedious`, `pg`, `pg-copy-streams`) are resolved on first use inside the strategy that needs them — so importing `/knex` or `/mikro` never forces a driver you do not use, and a Postgres-only service needs no MSSQL driver. Hitting a driver-backed path without its peer throws `"<feature> requires the optional peer dependency '<pkg>', which is not installed. Install it: pnpm add <pkg>"`.

When adding engine-bound code: load drivers via `loadOptionalPeer(name, feature, () => require(name))` from `src/infrastructure/bulk-insert/shared/optionalPeer.ts`, write type-only peer imports as `import type`, and never re-export an engine's modules from a barrel another engine's entry reaches. `pnpm build && pnpm check:peers` enforces this.

| Dependency | Required for |
|---|---|
| `@cleverjs/condition-builder` | Condition-based queries in repositories. Register `KyselyConditionAdapter` (`AdapterType.KYSELY`) for `MikroRepository.stream()`. **Not optional.** |
| `@mikro-orm/core` (`^7.2.13`) | `MikroRepository`, `MikroConnectionScope`. Keep the driver package (`@mikro-orm/postgresql` / `@mikro-orm/mssql`) on the same version: it brings the kysely the fixes need |
| `@mikro-orm/decorators` | Optional. Only if you choose decorator-based entities instead of the recommended `defineEntity()` from `@mikro-orm/core`. `/legacy` = TS experimental (needs `reflect-metadata`); `/es` = stage-3 standard. |
| `kysely` (>=0.27) | Runtime query builder used by MikroORM v7 and by the Mikro-side bulk insert strategies. Required to import `/mikro`. |
| `knex` | `KnexRepository`, `KnexConnectionScope`, knex-side bulk insert strategies |
| `pg` | PostgreSQL driver — shared between MikroORM (via `new PostgresDialect({ pool })`) and `PostgresCopyBulkInsertStrategy` |
| `pg-copy-streams` | `PostgresBulkInsertStrategy` (knex) / `PostgresCopyBulkInsertStrategy` (Mikro) |
| `tedious` (v19 or v20) | MSSQL driver — `MssqlBulkInsertStrategy` (knex) and `MssqlBulkLoadBulkInsertStrategy` (Mikro). Loaded on first MSSQL bulk insert, not at import. |
