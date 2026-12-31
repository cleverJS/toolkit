# Install the toolkit

`pnpm add @cleverjs/toolkit` alone does not work. The package is not on npmjs.org, and it does not bring a database library with it. This page shows how to reach the registry, which packages to add for your database library, and what to import from where.

## Supported versions

| What | Version |
|---|---|
| Node.js | 22.17 or later |
| PostgreSQL | 17 or later, tested on 18 |
| SQL Server | tested on 2019 |

The repositories and transactions also accept other databases of Knex and MikroORM, such as MySQL or SQLite, but the tests hardly cover them. There, `bulkInsert()` writes in batches. `scope.lock()` and `scope.stream()` throw, and the functions that recognise a database error always return `false`.

## Set up the registry

The package is published to GitHub Packages. That registry asks for a token even for a public package.

1. Add this line to the `.npmrc` file of your project and commit it. It sends every `@cleverjs` package to GitHub Packages. Without it, the package manager looks on npmjs.org and gets a 404.

   ```ini
   @cleverjs:registry=https://npm.pkg.github.com
   ```

2. Create a GitHub personal access token of the type "classic" with the scope `read:packages`. GitHub Packages does not take the other type of token.

3. Add this line to the `.npmrc` file in your home directory, and set the variable in your shell. The name of the variable is your choice.

   ```ini
   //npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_TOKEN}
   ```

Keep the token line out of the project file. pnpm ignores a variable in a token line of the project from 10.34.2 and 11.5.3 on, because a foreign repository could otherwise send your token to its own server. The install then fails with a 401.

In GitHub Actions, `actions/setup-node` writes the token line outside the project when you give it `registry-url`. It reads the token from `NODE_AUTH_TOKEN`:

```yaml
- uses: actions/setup-node@v4
  with:
    node-version: 24
    registry-url: https://npm.pkg.github.com
- run: pnpm install --frozen-lockfile
  env:
    NODE_AUTH_TOKEN: ${{ secrets.PACKAGES_TOKEN }}
```

`PACKAGES_TOKEN` stands for a secret that holds a token as in step 2.

## Install the packages

The toolkit uses the database library of your service and declares it as a peer package. So you install the library yourself, and only the one you use. [`@cleverjs/condition-builder`](https://github.com/cleverJS/condition-builder) builds the search conditions, and every set needs it.

The commands name version ranges, because the toolkit accepts only versions close to those it was tested with. It replaces internal methods of Knex and reads the results of Kysely directly. A peer warning about one of these packages means that this version was not tested. [Library workarounds](library-workarounds.md) lists the faults of these packages that the toolkit works around.

### Knex

```bash
# PostgreSQL
pnpm add @cleverjs/toolkit @cleverjs/condition-builder "knex@~3.3.0" pg

# SQL Server
pnpm add @cleverjs/toolkit @cleverjs/condition-builder "knex@~3.3.0" "tedious@^20.6.0"
```

`tedious` before 20.6.0 has known security faults: see the [advisories of tedious](https://github.com/tediousjs/tedious/security/advisories).

### MikroORM

```bash
# PostgreSQL
pnpm add @cleverjs/toolkit @cleverjs/condition-builder \
  "@mikro-orm/core@^7.2.17" "@mikro-orm/postgresql@^7.2.17" "kysely@^0.29.9"

# SQL Server
pnpm add @cleverjs/toolkit @cleverjs/condition-builder \
  "@mikro-orm/core@^7.2.17" "@mikro-orm/mssql@^7.2.17" "kysely@^0.29.9"
```

**Keep all `@mikro-orm/*` packages on the same version.** The driver package, `@mikro-orm/postgresql` or `@mikro-orm/mssql`, brings the versions of Kysely and `tedious` that MikroORM works with. When only `@mikro-orm/core` is raised, the peer warning of the toolkit goes away and the old versions stay. With the `tedious` 20.0.0 of an old `@mikro-orm/mssql`, the first `stream()` on SQL Server ends the process. Versions before 7.2.17 also have known security faults: see the [advisories of MikroORM](https://github.com/mikro-orm/mikro-orm/security/advisories).

Entities that you declare with `defineEntity()` need nothing more. For decorators, also install `@mikro-orm/decorators`. Its entry `/legacy` serves the `experimentalDecorators` of TypeScript, and its `ReflectMetadataProvider` needs the package `reflect-metadata`. The entry `/es` serves standard decorators.

### Encrypt the connection to SQL Server

Neither Knex nor MikroORM encrypts the connection to SQL Server unless you ask for it. Without encryption, the password of the database goes over the network readable too. Set `encrypt` where the service connects:

```typescript
// Knex
knex({ client: 'mssql', connection: { host, user, password, database, options: { encrypt: true } } })

// MikroORM
MikroORM.init({ /* your configuration */ driverOptions: { options: { encrypt: true } } })
```

The driver then also checks the certificate of the server, and refuses one that is self-signed. `trustServerCertificate: true` beside `encrypt` turns this check off. Use it only for a local test server, because with it anyone can pose as the server.

### Without a database

`@cleverjs/toolkit/objects` and `@cleverjs/toolkit/streams` need no other package. Everything you import from `@cleverjs/toolkit` itself, `Paginator` and `Cloner` included, also needs `@cleverjs/condition-builder`:

```bash
pnpm add @cleverjs/toolkit @cleverjs/condition-builder
```

### The version of the condition builder

Take `@cleverjs/condition-builder` 3.x, which the commands above install. The toolkit also accepts 1.1 or later and 2.x, so that a service can raise the two packages one after the other. But the older versions let a client filter by columns that it should not reach. [Upgrading to 3.0](https://github.com/cleverJS/condition-builder/blob/main/docs/upgrading-to-3.0.md) says why, and what to change in the service.

The examples in these pages are written for 3.x. With an older version, two things differ:

- **The adapters take no argument:** `new KnexConditionAdapter()` in place of `new KnexConditionAdapter({ dialect: 'postgres' })`.
- **`null` in a call of the builder is accepted.** In 2.x it means `IS NULL`, and in 1.x it finds no row. In 3.x it throws.

### Check the result

Load the entry you are going to use:

```bash
node -p "typeof require('@cleverjs/toolkit/knex').KnexRepository"     # function
node -p "typeof require('@cleverjs/toolkit/mikro').MikroRepository"   # function
```

An error `Cannot find module` names the package that is missing.

## Fast bulk inserts

`bulkInsert()` is several times faster when it can use the bulk protocol of the database: `COPY` on PostgreSQL, `BulkLoad` on SQL Server. What you have to add depends on the library:

| | PostgreSQL | SQL Server |
|---|---|---|
| Knex | the package `pg-copy-streams` | nothing |
| MikroORM | the packages `pg` and `pg-copy-streams` | one line in the configuration |

Skip this section if the service never calls `bulkInsert()`.

### COPY on PostgreSQL

```bash
pnpm add pg "pg-copy-streams@^7.0.0"
```

There is nothing to configure. When one of the two packages is missing, the repositories behave differently:

- `KnexRepository.bulkInsert()` throws an error that names the missing package.
- `MikroRepository.bulkInsert()` still works, but it inserts in batches. It prints one warning per process.

### BulkLoad with MikroORM on SQL Server

MikroORM must let the toolkit use its connections. Add `allowBulkLoad` to the configuration of MikroORM:

```typescript
import { allowBulkLoad } from '@cleverjs/toolkit/mikro'
import { MikroORM } from '@mikro-orm/mssql'

const orm = await MikroORM.init({
  // your configuration
  onCreateConnection: allowBulkLoad,
})
```

Without this line the rows go in batches, with one warning per process. In one measurement, 200,000 rows then took about 40 s instead of 1.2 s. On another database the line does nothing, so one configuration can serve several databases.

If the warning comes although the line is there, `allowBulkLoad` and the repository come from two installed copies of the toolkit. See [Keep one copy of the toolkit](#keep-one-copy-of-the-toolkit).

> [!WARNING]
> `BulkLoad` does not run `INSERT` triggers and does not check foreign keys and `CHECK` constraints, unless you ask for it. Read [What COPY and BulkLoad do not do](bulk-insert.md#what-copy-and-bulkload-do-not-do) before you add the line to a service that already writes with `bulkInsert()`.

If you already have an `onCreateConnection`, call `allowBulkLoad` inside it:

```typescript
onCreateConnection: async (connection) => {
  await allowBulkLoad(connection)
  // your own code
}
```

## Entry points

The package has five entries. Each one loads only the packages it needs, so a service on PostgreSQL never needs the driver of SQL Server.

| Import from | What it is for | Must be installed to import it | Needed when you use it |
|---|---|---|---|
| `@cleverjs/toolkit` | Interfaces, mappers, errors, utilities | `@cleverjs/condition-builder` | |
| `@cleverjs/toolkit/knex` | Repository, scope and bulk insert for Knex | `@cleverjs/condition-builder` | `knex` and its driver; `pg-copy-streams` for `COPY` |
| `@cleverjs/toolkit/mikro` | Repository, scope and bulk insert for MikroORM | `@cleverjs/condition-builder`, `@mikro-orm/core`, `kysely` | a MikroORM driver package; `pg` and `pg-copy-streams` for `COPY`; `tedious` for `BulkLoad` with a `factory` |
| `@cleverjs/toolkit/objects` | Object helpers only | | |
| `@cleverjs/toolkit/streams` | Stream helpers only | | |

The drivers for bulk inserts are loaded at the first `bulkInsert()`. When one is missing, the error names the feature and the command that installs it.

### What each entry exports

**`@cleverjs/toolkit`**

- [Repositories](repositories.md): `FieldMapper`, `IdentityMapper`, `MikroFieldMapper`, `MikroIdentityMapper`, `listWithPagination`, `buildPrimaryKeyCondition`. Types: `IRepository`, `IMapper`, `IRepositoryHooks`, `IFindAll`, `IFindAllWithSelect`, `ISort`, `FieldMapping`, `TPrimaryKeyPayload`, `TPrimaryKeyValue`.
- [Transactions](transactions.md) and [named locks](named-locks.md): `TransactionRolledBackError`, `LockNotGrantedError`. Types: `IConnectionScope`, `ITransactionLock`, `TransactionOptions`, `IsolationLevel`.
- [Database errors](database-errors.md): `isUniqueViolation`, `isForeignKeyViolation`, `isDeadlock`.
- [Streams](streams.md) and [bulk insert](bulk-insert.md). Types: `IRowStreamOptions`, `IBulkInsertStrategy`, `IBulkInsertOptions`.
- [Utilities](utilities.md): `Paginator`, `Cloner`, `StructuredCloner`, `JSONCloner`, `CLONEABLE`, `removeNullish`, `removeUndefined`, `isEmptyObject`, `isPlainObject`, `getKeyByValue`, `intersect`, `convertToBoolean`, `isInstanceOf`, `isInstanceOfByCondition`, `isExactInstanceOf`, `peekAndReplayStream`. Types: `IPaginatorOptions`, `ICloner`, `ICloneable`, `TClass`, `PropertySchema`.

**`@cleverjs/toolkit/knex`**

- `KnexRepository`, `KnexConnectionScope`. Types: `IKnexRepositoryConfig`, `IRowStreamOptions`.
- [Bulk insert strategies](bulk-insert-strategies.md): `resolveBulkInsertStrategy`, `PostgresBulkInsertStrategy`, `MssqlBulkInsertStrategy`, `FallbackBulkInsertStrategy`, `MssqlSchemaInspector`, `resolveTediousDataType`. Types: `IMssqlBulkInsertStrategyOptions`, `IMssqlSchemaInspector`, `IMssqlColumnDescriptor`, `ITediousColumnOptions`, `TediousDataType`.

**`@cleverjs/toolkit/mikro`**

- `MikroRepository`, `MikroConnectionScope`. Types: `IMikroRepositoryConfig`, `IRowStreamOptions`.
- [Bulk insert strategies](bulk-insert-strategies.md): `allowBulkLoad`, `resolveMikroBulkInsertStrategy`, `PostgresCopyBulkInsertStrategy`, `MssqlBulkLoadBulkInsertStrategy`, `KyselyChunkedBulkInsertStrategy`, `KyselyMssqlSchemaInspector`, `detectKyselyDialect`. Types: `IMikroBulkInsertStrategy`, `IMikroBulkInsertContext`, `IMikroBulkInsertResolverDeps`, `IPostgresCopyOptions`, `IPgPoolLike`, `IMssqlBulkLoadOptions`, `ITediousConnection`, `ITediousConnectionFactory`, `KyselyDialect`.

**`@cleverjs/toolkit/objects`**: `removeNullish`, `removeUndefined`, `isEmptyObject`, `isPlainObject`, `getKeyByValue`, `intersect`.

**`@cleverjs/toolkit/streams`**: `writeRow`, `peekAndReplayStream`, `readLines`, `inBatches`, `StreamLimit`. Types: `IReadLinesOptions`, `IStreamLimitOptions`.

## ES modules

The package is CommonJS, and named imports from an ES module work in every entry. `import` and `require` load the same copy.

Named imports from `@cleverjs/condition-builder` work there from its version 3.0 on. With an older one the code compiles, but the service fails when it starts: `Named export 'ConditionBuilder' not found`. Raise that package then. The default import, which the older versions need, still works in 3.0.

## Keep one copy of the toolkit

The toolkit keeps the state of each open transaction inside its own module: whether a call has failed, and whether a stream or a `bulkInsert()` is open. Two installed copies do not see each other's state. When the scope comes from one copy and the repository from another, a failed call no longer [makes the transaction rollback-only](transactions.md#rollback-only). Calls beside an open stream are not refused, and `allowBulkLoad` has no effect.

`pnpm why @cleverjs/toolkit` must show one version. A shared package of yours that uses the toolkit should declare it as a peer dependency, not as a dependency, so that it uses the copy of the service.

## When the installation fails

- **404 from `registry.npmjs.org`:** the `@cleverjs:registry` line is missing in the `.npmrc` of the project.
- **401 from `npm.pkg.github.com`:** the token did not arrive. The variable is not set, or the token line is in the project file and pnpm ignores it.
- **`Cannot find module '@cleverjs/condition-builder'`** or another package when the service starts: a peer package is not installed. See [Entry points](#entry-points).
- **`... requires the optional peer dependency '...', which is not installed`** at a `bulkInsert()`: see [Fast bulk inserts](#fast-bulk-inserts).
