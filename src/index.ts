// Application Layer
export { listWithPagination } from './utils/list-with-pagination'

// Infrastructure Layer (engine-agnostic)
export { IRepository, IInsertManyOptions, IMapper, IRepositoryHooks } from './infrastructure/IRepository'
export { buildPrimaryKeyCondition, TPrimaryKeyPayload, TPrimaryKeyValue } from './infrastructure/primary-key'
export { IFindAll, IFindAllWithSelect, ISort } from './infrastructure/types'
export type { IRowStreamOptions } from './infrastructure/stream/RowStream'
export { FieldMapper, FieldMapping, IdentityMapper, MikroIdentityMapper, MikroFieldMapper } from './infrastructure/mapper'

// Connection Scope (interface only — concrete implementations live in ./knex and ./mikro)
export { IConnectionScope, IsolationLevel, TransactionOptions } from './infrastructure/scope/IConnectionScope'
export { TransactionRolledBackError } from './infrastructure/scope/TransactionRolledBackError'
export { ITransactionLock } from './infrastructure/scope/ITransactionLock'
export { LockNotGrantedError } from './infrastructure/scope/LockNotGrantedError'
export { isDeadlock, isForeignKeyViolation, isLockTimeout, isUniqueViolation } from './infrastructure/database-errors'

// Bulk Insert (engine-agnostic contract only — concrete strategies live in ./knex and ./mikro)
export { IBulkInsertStrategy, IBulkInsertOptions } from './infrastructure/bulk-insert/IBulkInsertStrategy'

// Utils
export { Cloner, ICloneable, CLONEABLE, ICloner, JSONCloner, StructuredCloner } from './utils/clone'
export { removeNullish, removeUndefined, getKeyByValue, isEmptyObject, isPlainObject, intersect } from './utils/helpers/object'
export { Paginator, IPaginatorOptions } from './utils/Paginator'
export { peekAndReplayStream } from './utils/helpers/streams'
export { convertToBoolean } from './utils/helpers/converters'
export { TClass, PropertySchema } from './utils/types/types'
export * from './utils/helpers/type-guards'
