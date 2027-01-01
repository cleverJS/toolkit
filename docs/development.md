# Working on the toolkit

This page is for whoever changes the toolkit itself: how to set it up, how to test a change, which documents to update, and how a release is made. To use the toolkit in a service, start with the [README](../README.md).

## Set up

You need Node.js 22.17 or later, [pnpm](https://pnpm.io) and Docker.

One dependency, `@cleverjs/condition-builder`, comes from GitHub Packages, which gives nothing without a token. The `.npmrc` of the repository holds only the address of that registry. Your token belongs in the `.npmrc` of your home directory: do steps 2 and 3 of [Set up the registry](installation.md#set-up-the-registry). Then install:

```bash
pnpm install
```

Start the test databases. They keep their data in memory, so a restart gives you empty ones:

```bash
docker compose -f docker-compose.test.yml up -d
```

This starts PostgreSQL on port 5433 and SQL Server on port 1433. The tests take the addresses and passwords from `.env.test`.

## Check a change

This section has the commands. [What to test](what-to-test.md) says what to try for which change, because a green suite alone has missed serious faults.

| Command | What it checks |
| --- | --- |
| `pnpm tests --run` | the whole suite. Without `--run` it watches the files |
| `pnpm vitest run tests/utils/Cloner.spec.ts` | one file. Add `-t "<name>"` for one test |
| `pnpm exec tsc --noEmit -p tsconfig.build.json` | the types of `src/`, without writing files. Vitest does not check them, and `pnpm build` does it only at its end |
| `pnpm check:types` | the types that `scope.stream()` finds out from a query |
| `npx eslint src` | style and complexity. It must give no errors |
| `pnpm build` | writes `dist/`: JavaScript with SWC, declarations with `tsc` |
| `pnpm check:peers` | that no entry loads an optional package when it is imported, except `@mikro-orm/core` and `kysely` in `/mikro`. Reads `dist/` |
| `pnpm check:esm` | that every name can be imported from an ES module. Reads `dist/` |

The last two read `dist/`, so run `pnpm build` before them. The release workflow runs all of these except ESLint.

**Without SQL Server,** run `MSSQL_HOST= pnpm tests --run`. The specs for SQL Server then skip themselves. Run them before you finish a change under `src/infrastructure/`, because many faults show there only.

**When port 1433 is taken,** start SQL Server on another port, create the database `test_db` in it, and set the variables in the shell. They win over `.env.test`:

```bash
MSSQL_HOST=localhost MSSQL_PORT=14330 MSSQL_USER=sa MSSQL_PASSWORD='<password>' pnpm tests --run
```

Do not run the suite twice at the same time against one database. The specs create and drop tables there.

## Find your way in the code

```text
src/
├── index.ts, knex.ts, mikro.ts,     the entries of the package, one per engine
│   objects.ts, streams.ts
├── infrastructure/
│   ├── IRepository.ts               the contract of a repository, a mapper and the hooks
│   ├── Knex.repository.ts           the repository on Knex
│   ├── Mikro.repository.ts          the repository on MikroORM
│   ├── primary-key.ts               conditions for findById() and the like
│   ├── database-errors.ts           isUniqueViolation() and the like
│   ├── updateNotFound.ts            the error of updateOne() when the row is not there
│   ├── mapper/                      the built-in mappers
│   ├── scope/                       transactions, rollback-only, named locks
│   ├── stream/                      the reader behind repository.stream() and scope.stream()
│   ├── insert/                      the row numbers of MikroRepository.insertMany() on SQL Server
│   └── bulk-insert/
│       ├── knex/                    strategies for KnexRepository
│       ├── mikro/                   strategies for MikroRepository
│       └── shared/                  COPY, BulkLoad, limits and checks for both
└── utils/                           Paginator, Cloner, helpers
tests/                               the specs; tests/infrastructure/support/ has the shared helpers
scripts/                             check:peers and check:esm; load/ is the long load before a release
```

The name of a spec says what it needs: `.unit.spec.ts` no database, `.postgresql.spec.ts` and `.sqlserver.spec.ts` that database, `.contract.spec.ts` checks the internals of another package that the toolkit relies on.

Why transactions, streams and bulk inserts are built the way they are is written down in the [decision records](adr/README.md). Read the matching one before you propose another design.

Code that looks strange may work around a fault of a library. [Library workarounds](library-workarounds.md) lists these places and says when each one can go.

### Load a driver only when it is needed

A service installs only the packages of its own database. So the toolkit must not import a driver when an entry is loaded: one such import would make that driver mandatory for every service that uses the entry.

- Take types with `import type`.
- Load the driver at its first use with `loadOptionalPeer()` from `src/infrastructure/bulk-insert/shared/optionalPeer.ts`. When the package is missing, its error names the feature and the command to install it.

`pnpm check:peers` proves this on the built package. It loads each entry with one package blocked at a time.

## Which document to change

Change the document in the same commit as the code. Otherwise the two drift apart, and services rely on the document.

| Changed | Update |
| --- | --- |
| Anything a service notices: behaviour, types, errors, peer ranges | [CHANGELOG.md](../CHANGELOG.md), `AGENTS_INSTRUCTION.md` |
| Peer packages, entries, supported databases | [installation.md](installation.md) |
| `IRepository`, the repositories, mappers, hooks | [repositories.md](repositories.md) |
| `isUniqueViolation()` and its siblings | [database-errors.md](database-errors.md) |
| `scope.transaction()`, what makes a transaction fail | [transactions.md](transactions.md) |
| `scope.lock()` | [named-locks.md](named-locks.md) |
| How a query of your own runs on the scope | [complex-reads.md](complex-reads.md) |
| `repository.stream()`, `scope.stream()` | [streams.md](streams.md) |
| `bulkInsert()`, what it does with the rows, its errors and limits | [bulk-insert.md](bulk-insert.md) |
| A strategy of `bulkInsert()` or its options | [bulk-insert-strategies.md](bulk-insert-strategies.md) |
| `src/utils/` | [utilities.md](utilities.md) |
| A script in `package.json`, the test databases, the release | this page |
| A workaround for a fault of a library, or the allowed version of one | [library-workarounds.md](library-workarounds.md) |
| A fault that was found by a new kind of test, a gap that is tested now, or `scripts/load/` | [what-to-test.md](what-to-test.md) |
| A decision that had real alternatives | a new record in [adr/](adr/README.md) |

`AGENTS_INSTRUCTION.md` holds the same facts in a dense form for AI agents that work in a service. It stays at the root of the package, because services point to it by that path.

A new page needs a row here and in the table of the README. The package takes every `docs/*.md` and `docs/adr/*.md`.

## Commit

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), such as `fix(streams): give the connection back after a failed read`. Mark a breaking change with `!` before the colon. Add a body only when the reason is not plain from the change.

## Release

A push publishes nothing. A published GitHub Release starts the workflow `Release Package`, which tests, builds and publishes to GitHub Packages.

1. In `CHANGELOG.md`, replace `Unreleased` in the heading of the version with the date, and correct the compare links at the bottom.
2. Set the same version in `package.json`. The workflow stops when the tag and this version differ.
3. Commit both as `chore(release): X.Y.Z`, and push.
4. Create a GitHub Release with the tag `X.Y.Z`, without a `v`.

A version with a suffix, such as `5.0.0-beta.1`, is published under the npm tag `next`. Every other version becomes `latest`.

To see what would be published, run `npm pack --dry-run` after a build, or start the workflow by hand with `dry_run`. **Started by hand without `dry_run`, the workflow publishes** and creates no git tag, so set the tag yourself then.
