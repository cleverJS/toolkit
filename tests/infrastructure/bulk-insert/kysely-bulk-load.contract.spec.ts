import { CompiledQuery, Kysely, MssqlDialect } from 'kysely'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import * as ownTedious from 'tedious'
import { afterEach, describe, expect, it } from 'vitest'

type TTedious = typeof ownTedious

const ofMikroOrm = createRequire(createRequire(__filename).resolve('@mikro-orm/mssql'))
const copies: [string, TTedious][] = [
  ['the toolkit', ownTedious],
  ['MikroORM', ofMikroOrm('tedious') as TTedious],
]

class FakeConnection extends EventEmitter {
  public readonly requests: ownTedious.Request[] = []

  public connect(done: () => void): void {
    done()
  }

  public beginTransaction(done: () => void): void {
    done()
  }

  public rollbackTransaction(done: () => void): void {
    done()
  }

  public execSql(request: ownTedious.Request): void {
    const row = [{ metadata: { colName: 'level' }, value: 2 }]
    request.emit('row', row)
    request.callback(undefined, 1)
    request.emit('requestCompleted')
  }
}

class PoolOfOne {
  public constructor(private readonly options: { create: () => Promise<unknown> }) {}

  public acquire(): { promise: Promise<unknown> } {
    return { promise: this.options.create() }
  }

  public release(): void {}
}

describe.each(copies)('contract with Kysely and with the tedious of %s, which BulkLoad of MikroRepository needs', (_name, tedious) => {
  const connection = new FakeConnection()
  const seen: ownTedious.Request[] = []
  const kysely = new Kysely<any>({
    dialect: new MssqlDialect({
      tarn: { Pool: PoolOfOne as never, options: { min: 0, max: 1 } },
      tedious: { ...tedious, connectionFactory: () => connection as never },
    }),
  })
  const execSql = connection.execSql.bind(connection) as FakeConnection['execSql']
  connection.execSql = (request) => {
    seen.push(request)
    setTimeout(() => execSql(request), 5)
  }

  afterEach(() => {
    seen.length = 0
  })

  const marker = CompiledQuery.raw('the text', ['the token', Buffer.alloc(1)])

  it('a query reaches execSql() of the connection object, may be sent later, and its parameters carry the types of that tedious', async () => {
    await kysely.executeQuery(marker)

    expect(seen.map(({ sqlTextOrProcedure }) => sqlTextOrProcedure)).toEqual(['the text'])
    const [token, bytes] = (seen[0] as unknown as { parameters: { type: { name: string }; value: unknown }[] }).parameters
    expect(token.value).toBe('the token')
    expect(token.type).toBe(tedious.TYPES.NVarChar)
    expect(bytes.type).toBe(tedious.TYPES.VarBinary)
    expect([token.type.name, bytes.type.name]).toEqual(['NVarChar', 'VarBinary'])
  })

  it('also in a transaction that MikroORM opens with startTransaction()', async () => {
    const transaction = await kysely.startTransaction().execute()
    seen.length = 0

    await transaction.executeQuery(marker)

    expect(seen.map(({ sqlTextOrProcedure }) => sqlTextOrProcedure)).toEqual(['the text'])
    await transaction.rollback().execute()
  })

  it('a bulk load declares a text column by the length it gets', () => {
    const load = new tedious.Connection({ server: 'none' }).newBulkLoad('[a].[b]', {}, () => undefined)
    load.addColumn('short', tedious.TYPES.NVarChar, { length: 4000, nullable: true })
    load.addColumn('long', tedious.TYPES.NVarChar, { length: Infinity, nullable: true })
    load.addColumn('bytes', tedious.TYPES.VarBinary, { length: Infinity, nullable: true })

    const { getBulkInsertSql: sql } = load as unknown as { getBulkInsertSql: (this: unknown) => string }
    expect(sql.call(load)).toBe('insert bulk [a].[b]([short] nvarchar(4000), [long] nvarchar(max), [bytes] varbinary(max))')
  })
})
