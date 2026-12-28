// A TCP proxy between the pool and the database. All traffic of the load goes through it,
// so it can cut a connection at a chosen moment, and it counts the open ones.
import { connect, createServer, type Server, type Socket } from 'node:net'

/** `before`: the server never gets the next request. `after`: the server gets it, but its answer is lost. */
export type TCut = 'now' | 'before' | 'after'

interface IPipe {
  client: Socket
  upstream: Socket
  cut?: TCut
  isAnswerLost: boolean
  isReset: boolean
  chunks: number
}

/** A login takes fewer chunks than this on both databases. */
const CHUNKS_OF_A_LOGIN = 14

export class CuttingProxy {
  cuts = 0
  lastCutAt = 0
  readonly #pipes = new Map<number, IPipe>()
  readonly #server: Server

  constructor(target: { host: string; port: number }) {
    this.#server = createServer((client) => this.#join(client, connect(target)))
  }

  get openConnections(): number {
    return this.#pipes.size
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve))
    return (this.#server.address() as { port: number }).port
  }

  async close(): Promise<void> {
    const closed = new Promise((resolve) => this.#server.close(resolve))
    for (const pipe of this.#pipes.values()) this.#end(pipe)
    await closed
  }

  /** `clientPort` is the local port of the driver's socket. */
  cut(clientPort: number | undefined, cut: TCut, isReset: boolean): void {
    const pipe = clientPort === undefined ? undefined : this.#pipes.get(clientPort)
    if (!pipe || pipe.cut) return
    // On macOS a reset during the login can get lost, and the driver then waits for ever. So a login is closed the normal way.
    pipe.isReset = isReset && pipe.chunks >= CHUNKS_OF_A_LOGIN
    if (cut === 'now') this.#cutNow(pipe)
    else pipe.cut = cut
  }

  cutOne(index: number, cut: TCut, isReset: boolean): void {
    const ports = [...this.#pipes.keys()]
    if (ports.length > 0) this.cut(ports[index % ports.length], cut, isReset)
  }

  /** Takes back the cuts that still wait for a request. */
  disarm(): void {
    for (const pipe of this.#pipes.values()) {
      if (!pipe.isAnswerLost) pipe.cut = undefined
    }
  }

  #join(client: Socket, upstream: Socket): void {
    const port = client.remotePort as number
    const pipe: IPipe = { client, upstream, isAnswerLost: false, isReset: false, chunks: 0 }
    this.#pipes.set(port, pipe)
    client.setNoDelay(true)
    upstream.setNoDelay(true)

    client.on('data', (chunk) => {
      pipe.chunks += 1
      if (pipe.cut === 'before') return this.#cutNow(pipe)
      if (pipe.cut === 'after') pipe.isAnswerLost = true
      this.#pass(chunk, client, upstream)
    })
    upstream.on('data', (chunk) => {
      pipe.chunks += 1
      if (pipe.isAnswerLost) return this.#cutNow(pipe)
      this.#pass(chunk, upstream, client)
    })
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ]) {
      socket.on('error', () => undefined)
      socket.on('end', () => other.end())
      socket.on('close', () => {
        other.destroy()
        if (this.#pipes.get(port) === pipe) this.#pipes.delete(port)
      })
    }
  }

  #pass(chunk: Buffer, from: Socket, to: Socket): void {
    if (to.write(chunk)) return
    from.pause()
    to.once('drain', () => from.resume())
  }

  #cutNow(pipe: IPipe): void {
    this.cuts += 1
    this.lastCutAt = Date.now()
    this.#end(pipe)
  }

  #end({ client, upstream, isReset }: IPipe): void {
    if (isReset) client.resetAndDestroy()
    else client.destroy()
    upstream.destroy()
  }
}
