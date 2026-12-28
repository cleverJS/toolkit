export class LockNotGrantedError extends Error {
  public constructor(
    public readonly lockName: string,
    public readonly reason: 'timeout' | 'deadlock',
    cause?: unknown
  ) {
    super(
      reason === 'timeout'
        ? 'The lock was not granted: another transaction still holds it'
        : 'The lock was not granted: waiting for it would be a deadlock',
      cause === undefined ? undefined : { cause }
    )
    this.name = 'LockNotGrantedError'
  }
}
