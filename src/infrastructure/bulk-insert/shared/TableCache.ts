export class TableCache<T> {
  readonly #known = new Map<string, T>()

  public constructor(private readonly isOn = true) {}

  public async read(table: string, load: () => Promise<T>): Promise<T> {
    const known = this.#known.get(table)
    if (known !== undefined) {
      return known
    }
    const loaded = await load()
    if (this.isOn) {
      this.#known.set(table, loaded)
    }
    return loaded
  }
}
