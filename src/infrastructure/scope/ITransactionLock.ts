export interface ITransactionLock {
  /** Takes a named lock, exclusive by default, and holds it until the transaction ends. */
  lock(name: string, options: { waitMs: number; mode?: 'exclusive' | 'shared' }): Promise<void>
}
