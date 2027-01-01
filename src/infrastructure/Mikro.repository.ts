import { AdapterType, Condition, ConditionAdapterRegistry, KyselyConditionApplier } from '@cleverjs/condition-builder'
import {
  BaseEntity,
  EntityClass,
  EntityDTO,
  EntityManager,
  EntityMetadata,
  EntityName,
  EntityRepository,
  FilterQuery,
  FromEntityType,
  isRaw,
  Primary,
  Reference,
  Utils,
  wrap,
} from '@mikro-orm/core'
import type { FindAllOptions } from '@mikro-orm/core/drivers/IDatabaseDriver'
import type { EntityData } from '@mikro-orm/core/typings'
import type { Kysely, SelectQueryBuilder } from 'kysely'
import { Readable } from 'stream'

import { isPlainObject, removeUndefined } from '../utils/helpers/object'
import { Paginator } from '../utils/Paginator'
import { PropertySchema } from '../utils/types/types'

import { detectKyselyDialect, IMikroBulkInsertStrategy, resolveMikroBulkInsertStrategy } from './bulk-insert/mikro'
import { columnsOf, fieldsToInsert } from './bulk-insert/mikro/columnsOfEntity'
import { dateAsText, valueAsSentBy } from './bulk-insert/mikro/valueAsSentBy'
import { insertFrom } from './bulk-insert/shared/insertFrom'
import { assertBatchSize, DEFAULT_BATCH_SIZE, MSSQL_LIMITS } from './bulk-insert/shared/insertLimits'
import { withRowNumbers } from './insert/withRowNumbers'
import { IInsertManyOptions, IMapper, IRepository, IRepositoryHooks } from './IRepository'
import { buildPrimaryKeyCondition, TPrimaryKeyPayload } from './primary-key'
import { IConnectionScope } from './scope'
import { MikroTransactionLevel } from './scope/MikroTransactionLevel'
import { kyselyRows } from './stream/kyselyRows'
import { IRowStreamOptions, libraryRows } from './stream/RowStream'
import { IFindAll, IFindAllWithSelect } from './types'
import { updateNotFound } from './updateNotFound'

const SAFE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_.]*$/

type PrimaryKey = string | number
type AnyKysely = Kysely<any>

export interface IMikroRepositoryConfig<DBEntity extends BaseEntity = any, DomainEntity = any> {
  entityClass: EntityName<DBEntity>
  conditionRegistry: ConditionAdapterRegistry
  hooks?: IRepositoryHooks<DomainEntity>
  /**
   * Bulk insert backend. Defaults to what `resolveMikroBulkInsertStrategy()` picks for the database:
   * `PostgresCopyBulkInsertStrategy` on PostgreSQL, `MssqlBulkLoadBulkInsertStrategy` on SQL Server,
   * `KyselyChunkedBulkInsertStrategy` elsewhere.
   */
  bulkInsertStrategy?: IMikroBulkInsertStrategy
}

export class MikroRepository<DBEntity extends BaseEntity, DomainEntity, TPrimaryKey extends keyof DomainEntity = never> implements IRepository<
  DomainEntity,
  TPrimaryKey
> {
  public readonly primary?: string[]

  #resolvedBulkInsertStrategy?: IMikroBulkInsertStrategy

  public constructor(
    protected readonly scope: IConnectionScope<EntityManager>,
    protected readonly mapper: IMapper<DomainEntity, DBEntity>,
    protected readonly config: IMikroRepositoryConfig<DBEntity, DomainEntity>
  ) {
    const meta = this.em.getMetadata().get(this.config.entityClass)
    this.primary = meta.primaryKeys
  }

  private get em(): EntityManager {
    return this.scope.getConnection()
  }

  public async count(condition?: Condition): Promise<number> {
    const filter = this.#serializeCondition(condition)
    return this.#inOwnFork((repository) => repository.count(filter, { cache: false }))
  }

  public async delete(condition: Condition): Promise<number> {
    const filter = this.#serializeCondition(condition)
    return this.#inOwnFork((repository) => repository.nativeDelete(filter))
  }

  public async deleteById(id: TPrimaryKeyPayload): Promise<number> {
    return this.delete(buildPrimaryKeyCondition(this.primary, id))
  }

  public async findAll(payload: IFindAll = {}): Promise<DomainEntity[]> {
    const { condition, paginator, sort } = payload

    if (paginator && paginator.getLimit() > 1 && !sort) {
      throw new Error('Sort is required when paginator is used')
    }

    const filter = this.#serializeCondition(condition)
    const options = this.#buildFindOptions(filter, sort, paginator)

    const items = await this.#inOwnFork((repository) => repository.findAll(options as any))

    return items.map((i) => this.mapper.toDomain(i as DBEntity))
  }

  public async findPartial<R = Partial<DomainEntity>>(payload: IFindAllWithSelect): Promise<R[]> {
    const { condition, paginator, sort, select } = payload

    if (paginator && paginator.getLimit() > 1 && !sort) {
      throw new Error('Sort is required when paginator is used')
    }

    const filter = this.#serializeCondition(condition)
    const mappedSelect = select ? this.#mapSelect(select) : select
    const options = this.#buildFindOptions(filter, sort, paginator)
    options.fields = mappedSelect as unknown as FindAllOptions<DBEntity>['fields']

    const items = await this.#inOwnFork((repository) => repository.findAll(options as any))

    return items as unknown as R[]
  }

  public async findOne(condition: Condition): Promise<DomainEntity | null> {
    const paginator = new Paginator({ perPage: 1 })

    // Use primary key for deterministic ordering when no sort is specified
    const defaultSort = this.primary?.length ? { [this.primary[0]]: 'asc' as const } : undefined
    const items = await this.findAll({ condition, paginator, sort: defaultSort })

    return items.length ? items[0] : null
  }

  public async findById(id: TPrimaryKeyPayload): Promise<DomainEntity | null> {
    return this.findOne(buildPrimaryKeyCondition(this.primary, id))
  }

  public async insert(data: Omit<DomainEntity, TPrimaryKey>): Promise<DomainEntity> {
    const processed = this.config.hooks?.beforeInsert?.(data as DomainEntity) ?? data
    const nextEntity = await this.#inOwnFork(async (_repository, em) => {
      const entity = this.mapper.toEntity(this.#withOwnReferences(em, processed as DomainEntity))
      const created = em.create(this.config.entityClass, entity as never)
      await em.persist(created).flush()
      return created
    })

    return this.mapper.toDomain(nextEntity)
  }

  public async updateOne(condition: Readonly<Condition>, data: Partial<PropertySchema<DomainEntity>>): Promise<DomainEntity> {
    data = this.config.hooks?.beforeUpdate?.(data) ?? data
    const updateEntity = this.mapper.toPersistence(data) as UpdateDto<DBEntity>
    if (!isPlainObject(updateEntity)) {
      throw new Error(
        'toPersistence() must return a plain object, not a class instance. ' +
          'Class instances carry default field values that corrupt partial updates.'
      )
    }
    const cleanedEntity = removeUndefined(updateEntity)
    const filter = this.#serializeCondition(condition)
    const readToWrite = { ...this.#buildFindOptions(filter, undefined, undefined, 2), connectionType: 'write', disableIdentityMap: false }

    const item = await this.#inOwnFork(async (repository, em) => {
      const items = await repository.findAll(readToWrite as any)

      if (!items.length) {
        throw updateNotFound()
      }

      if (items.length > 1) {
        throw new Error('Multiple entities found for update')
      }

      items[0].assign(this.#withOwnReferences(em, cleanedEntity))
      await em.flush()
      return items[0]
    })

    return this.mapper.toDomain(item)
  }

  public async updateById(id: TPrimaryKeyPayload, data: Partial<PropertySchema<DomainEntity>>): Promise<DomainEntity> {
    return this.updateOne(buildPrimaryKeyCondition(this.primary, id), data)
  }

  public async update(condition: Readonly<Condition>, data: Partial<PropertySchema<DomainEntity>>): Promise<number> {
    data = this.config.hooks?.beforeUpdate?.(data) ?? data
    const updateEntity = this.mapper.toPersistence(data) as EntityData<DBEntity>
    if (!isPlainObject(updateEntity)) {
      throw new Error(
        'toPersistence() must return a plain object, not a class instance. ' +
          'Class instances carry default field values that corrupt partial updates.'
      )
    }
    const cleanedEntity = removeUndefined(updateEntity)
    const filter = this.#serializeCondition(condition)

    return this.#inOwnFork((repository) => repository.nativeUpdate(filter, cleanedEntity))
  }

  public async insertMany<R = PrimaryKey[]>(
    items: Omit<DomainEntity, TPrimaryKey>[],
    { batchSize = DEFAULT_BATCH_SIZE }: IInsertManyOptions = {}
  ): Promise<R> {
    assertBatchSize(batchSize)
    if (!items.length) {
      return [] as R
    }

    const processed = this.config.hooks?.beforeInsert
      ? items.map((i) => this.config.hooks!.beforeInsert!(i as DomainEntity) as Omit<DomainEntity, TPrimaryKey>)
      : items
    const keys = await this.#inOwnFork((_repository, em) => {
      const rows = processed.map((i) => this.mapper.toEntity(this.#withOwnReferences(em, i as DomainEntity)))
      const usesOutput = em.getPlatform().usesOutputStatement()
      const own = usesOutput && !this.#haveKeys(rows) ? withRowNumbers(em) : em
      const partSize = usesOutput ? Math.min(batchSize, MSSQL_LIMITS.rows) : batchSize
      const send = (sender: EntityManager): Promise<PrimaryKey[]> => this.#sendParts(sender, rows, partSize)
      return rows.length > 1 && !this.scope.isInTransaction() ? own.transactional(send, { clear: true }) : send(own)
    })

    return keys as R
  }

  public stream<R>(payload: IFindAllWithSelect, options?: IRowStreamOptions): Readable & AsyncIterable<R> {
    const { select = '*', paginator, condition, sort } = payload

    if (paginator && !sort) {
      throw new Error('Sort is required when paginator is used')
    }

    const level = MikroTransactionLevel.of(this.em)
    const kysely = this.getKysely()
    const table = this.getTable()
    let qb = kysely.selectFrom(table) as SelectQueryBuilder<any, string, any>

    const propertyColumns = this.#columnsOfProperties()
    const fieldMapping = this.#columnsOfFields(propertyColumns)
    const columnOf = (field: string, context: string): string => {
      const column = fieldMapping[field] ?? field
      MikroRepository.#validateIdentifier(column, context)
      return column
    }

    const fields = [select].flat()
    qb = fields.includes('*') ? qb.selectAll() : qb.select([...new Set(fields.map((field) => columnOf(field, 'select')))])

    for (const [field, dir] of Object.entries(sort ?? {})) {
      qb = qb.orderBy(columnOf(field, 'sort'), dir)
    }

    if (paginator) {
      if (detectKyselyDialect(kysely) === 'mssql') {
        qb = qb.offset(paginator.getOffset()).fetch(paginator.getLimit())
      } else {
        if (paginator.getLimit()) qb = qb.limit(paginator.getLimit())
        if (paginator.getOffset()) qb = qb.offset(paginator.getOffset())
      }
    }

    if (condition) {
      const serializer = this.config.conditionRegistry.getSerializer<KyselyConditionApplier>(AdapterType.KYSELY)
      qb = serializer.serialize(condition, { fieldMapping })(qb)
    }

    const query = qb.compile()
    const platform = this.em.getPlatform()
    const parameters = query.parameters.map((value) => (value instanceof Date ? dateAsText(platform, value) : value))
    const rows = kyselyRows(kysely, { ...query, parameters }) ?? libraryRows(() => qb.stream(), kysely.isTransaction)
    return MikroTransactionLevel.openStream(level, rows, this.#rawRowToDomain(propertyColumns), options)
  }

  public async bulkInsert(stream: Readable & AsyncIterable<DomainEntity>, options?: IRowStreamOptions): Promise<number> {
    const level = MikroTransactionLevel.of(this.em)
    const meta = this.em.getMetadata().get(this.config.entityClass) as EntityMetadata
    const { columnOfField, toRow } = fieldsToInsert(meta)
    const toEntity = (row: DomainEntity): Record<string, unknown> =>
      toRow(this.mapper.toEntity(this.config.hooks?.beforeInsert?.(row) ?? row) as Record<string, unknown>)

    return insertFrom<DomainEntity, Record<string, unknown>>(
      {
        source: stream,
        level,
        toEntity,
        prepare: (first, entities) => {
          const given = Object.entries(first).filter(([field, value]) => Object.hasOwn(columnOfField, field) && typeof value !== 'function')
          const objectToDBmapping = Object.fromEntries(given.map(([field]) => [field, columnOfField[field]]))
          const valueAsSent = valueAsSentBy(this.em.getPlatform(), meta)

          return () => {
            level?.assertOpen()
            const kysely = this.getKysely()
            const strategy = this.config.bulkInsertStrategy ?? (this.#resolvedBulkInsertStrategy ??= resolveMikroBulkInsertStrategy({ kysely }))
            return strategy.execute({
              kysely,
              isInTransaction: this.em.isInTransaction(),
              table: this.getTable(),
              stream: entities,
              objectToDBmapping,
              valueAsSent,
            })
          }
        },
      },
      options
    )
  }

  protected getKysely(): AnyKysely {
    return (this.em as unknown as { getKysely(): AnyKysely }).getKysely()
  }

  protected getTable(): string {
    const meta = this.em.getMetadata().get(this.config.entityClass) as EntityMetadata
    // Qualify with the schema that `insert()` writes to: the one of the entity,
    // else of the EntityManager, else of the configuration. Consumers (Kysely,
    // the COPY builder, SQL Server) all parse `schema.table`. MikroORM leaves
    // the default schema of the database out of its statements.
    const schema = this.em.getDriver().getSchemaName(meta, { schema: this.em.schema })
    const isNamed = schema === meta.schema || schema !== this.em.getPlatform().getDefaultSchemaName()
    return schema && isNamed ? `${schema}.${meta.tableName}` : meta.tableName
  }

  // The new MikroORM 7 typing folds in a `WithUsingOptions` conditional over `IndexName<Entity>`,
  // which TS cannot reduce while `DBEntity` is still a free generic. The runtime shape we hand
  // back is exactly what `EntityRepository.findAll` expects, so the cast is safe.
  #buildFindOptions(
    filter: FilterQuery<DBEntity>,
    sort?: Record<string, 'asc' | 'desc'>,
    paginator?: Paginator,
    limit?: number
  ): FindAllOptionsArg<DBEntity> {
    const options: Record<string, unknown> = { cache: false }

    if (sort) {
      const orderBy: Record<string, 'asc' | 'desc'> = {}
      for (const [field, dir] of Object.entries(sort)) {
        const mapped = this.#mapField(field)
        MikroRepository.#validateIdentifier(mapped, 'sort')
        orderBy[mapped] = dir
      }
      options.orderBy = orderBy
    }

    if (paginator) {
      options.limit = paginator.getLimit()
      options.offset = paginator.getOffset()
    }

    if (limit !== undefined) {
      options.limit = limit
    }

    if (Object.keys(filter).length > 0) {
      options.where = filter
    }

    return options
  }

  #mapField(field: string): string {
    const mapping = this.mapper.getFieldMapping()
    if (!mapping) return field
    return mapping[field] ?? field
  }

  // eslint-disable-next-line sonarjs/function-return-type
  #mapSelect(select: string | string[]): string | string[] {
    if (!Array.isArray(select)) return select === '*' ? select : this.#mapField(select)
    return select.map((f) => (f === '*' ? f : this.#mapField(f)))
  }

  static #validateIdentifier(name: string, context: string): void {
    if (!SAFE_IDENTIFIER_RE.test(name)) {
      throw new Error(`Invalid ${context} field name: ${name}`)
    }
  }

  static async #reportingFailure<T>(call: () => Promise<T>, report: (error: unknown) => void): Promise<T> {
    try {
      return await call()
    } catch (error) {
      report(error)
      throw error
    }
  }

  async #admitCall(): Promise<MikroTransactionLevel | undefined> {
    const level = MikroTransactionLevel.of(this.em)
    await level?.admitCall()
    return level
  }

  async #inOwnFork<T>(work: (repository: EntityRepository<DBEntity>, em: EntityManager) => Promise<T>): Promise<T> {
    const level = await this.#admitCall()
    const em = this.em.fork({ clear: true, keepTransactionContext: true })
    const result = await MikroRepository.#reportingFailure(
      () => work(em.getRepository(this.config.entityClass), em),
      (error) => level?.failOnDatabaseError(error)
    )
    if (em.getUnitOfWork(false).getIdentityMap().values().length) {
      MikroTransactionLevel.of(em)?.adopt(em)
    }
    return result
  }

  async #sendParts(em: EntityManager, rows: DBEntity[], partSize: number): Promise<PrimaryKey[]> {
    const level = MikroTransactionLevel.of(em)
    const keys: PrimaryKey[] = []
    for (let from = 0; from < rows.length; from += partSize) {
      const part = rows.slice(from, from + partSize)
      const send = (): Promise<unknown[]> => em.getRepository(this.config.entityClass).insertMany(part)
      const sent = await (from > 0 ? MikroTransactionLevel.reportingFailure(level, send) : send())
      for (const [index, key] of sent.entries()) {
        const row = part.at(index)
        keys.push((Utils.isEntity<DBEntity>(row) ? this.#keyOf(row) : key) as PrimaryKey)
      }
    }
    return keys
  }

  #haveKeys(rows: DBEntity[]): boolean {
    const { primaryKeys } = this.em.getMetadata().get(this.config.entityClass)
    return rows.every((row) => primaryKeys.every((name) => row[name] != null && !isRaw(row[name])))
  }

  #keyOf(entity: DBEntity): unknown {
    const { primaryKeys } = this.em.getMetadata().get(this.config.entityClass)
    const parts = primaryKeys.map((name): [string, unknown] => [name, MikroRepository.#plainKey(entity[name])])
    return parts.length > 1 ? Object.fromEntries(parts) : parts[0][1]
  }

  static #plainKey(value: unknown): unknown {
    const target: unknown = Reference.isReference(value) ? value.unwrap() : value
    const key: unknown = Utils.isEntity<object>(target, true) ? wrap(target, true).getPrimaryKey() : target
    return typeof key === 'bigint' ? String(key) : (key ?? null)
  }

  #withOwnReferences<T>(em: EntityManager, data: T): T {
    let changed = false
    const properties = Object.entries(data as Record<string, unknown>).map(([key, value]): [string, PropertyDescriptor] => {
      const own = this.#ownValue(em, value)
      changed ||= own !== value
      return [key, { value: own, writable: true, enumerable: true, configurable: true }]
    })
    const descriptors: PropertyDescriptorMap = Object.fromEntries(properties)
    return changed ? (Object.create(Object.getPrototypeOf(data) as object | null, descriptors) as T) : data
  }

  #ownValue(em: EntityManager, value: unknown): unknown {
    if (!Array.isArray(value) && !Utils.isCollection(value)) {
      return this.#ownEntity(em, value)
    }
    const items: unknown[] = Array.isArray(value) ? value : value.getItems(false)
    const local = items.map((item) => this.#ownEntity(em, item))
    return local.some((item, index) => item !== items.at(index)) ? local : value
  }

  #ownEntity(em: EntityManager, value: unknown): unknown {
    const wrapped = Reference.isReference(value)
    const target: unknown = wrapped ? value.unwrap() : value
    if (!Utils.isEntity<object>(target) || !wrap(target, true).isManaged()) {
      return value
    }
    const meta = em.getMetadata().find(target.constructor as EntityClass<object>)
    const key: unknown = meta ? Utils.getPrimaryKeyValues(target, meta, true) : null
    if (!meta || key == null || (Array.isArray(key) && key.some((part) => part == null))) {
      return value
    }
    return em.getReference(meta.class, key as Primary<object>, { wrapped })
  }

  // eslint-disable-next-line sonarjs/function-return-type
  #serializeCondition(condition?: Condition): FilterQuery<DBEntity> {
    if (condition == null) {
      return {}
    }

    const serializer = this.config.conditionRegistry.getSerializer<FilterQuery<DBEntity>>(AdapterType.MIKROORM)
    const fieldMapping = this.mapper.getFieldMapping()
    return serializer.serialize(condition, fieldMapping ? { fieldMapping } : undefined)
  }

  #columnsOfProperties(): Record<string, string> {
    const { props } = this.em.getMetadata().get(this.config.entityClass) as EntityMetadata
    const columns = props.map((property) => [property.name, columnsOf(property).at(0)])
    return Object.fromEntries(columns.filter(([, column]) => column)) as Record<string, string>
  }

  #columnsOfFields(propertyColumns: Record<string, string>): Record<string, string> {
    const renamed = Object.entries(this.mapper.getFieldMapping() ?? {}).map(([field, name]) => [field, propertyColumns[name] ?? name])
    return { ...propertyColumns, ...(Object.fromEntries(renamed) as Record<string, string>) }
  }

  #rawRowToDomain(propertyColumns: Record<string, string>): (rawRow: unknown) => DomainEntity {
    const propertiesOfColumn = new Map<string, string[]>()
    for (const [name, column] of Object.entries(propertyColumns)) {
      propertiesOfColumn.set(column, [...(propertiesOfColumn.get(column) ?? []), name])
    }

    return (rawRow) => {
      // Convert DB row (snake_case) to entity shape (camelCase)
      const entityData: Record<string, unknown> = {}
      for (const [dbField, value] of Object.entries(rawRow as Record<string, unknown>)) {
        for (const entityField of propertiesOfColumn.get(dbField) ?? [dbField]) {
          entityData[entityField] = value
        }
      }

      // Now convert to domain using the mapper
      return this.mapper.toDomain(entityData as DBEntity)
    }
  }
}

type UpdateDto<Entity> = Partial<EntityDTO<FromEntityType<Entity>>>

// Argument type for `EntityRepository.findAll` — the v7 signature wraps options in
// `WithUsingOptions<FindAllOptions<E>, E, IndexName<E>>`. We construct the option bag dynamically
// and rely on the `findAll` parameter type to validate at the call site.
type FindAllOptionsArg<E extends object> = Parameters<EntityRepository<E>['findAll']>[0] & object
