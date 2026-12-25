export class TransactionRolledBackError extends Error {
  public constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'TransactionRolledBackError'
  }

  public static callRefused(cause: unknown): TransactionRolledBackError {
    return new TransactionRolledBackError('A database call failed earlier in this transaction, so this call was not sent', cause)
  }

  public static commitRefused(cause: unknown): TransactionRolledBackError {
    return new TransactionRolledBackError(
      'A database call failed inside this transaction and the error was caught; the transaction was rolled back',
      cause
    )
  }
}
