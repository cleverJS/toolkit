const given = new Set<string>()

export function warnOnce(message: string): void {
  if (!given.has(message)) {
    given.add(message)
    process.emitWarning(message)
  }
}
