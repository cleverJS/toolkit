export interface IGate {
  readonly opened: Promise<void>
  readonly open: () => void
}

export function gate(): IGate {
  let open = (): void => undefined
  const opened = new Promise<void>((resolve) => (open = resolve))
  return { opened, open }
}
