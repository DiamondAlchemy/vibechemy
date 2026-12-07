import { authenticateClient } from './auth'
import { checkSocketPath } from './socket'
import { createConnection, type Socket } from 'node:net'
import { HANDSHAKE_BYTES, HANDSHAKE_MS } from './limits'
import { encodeLine, LineReader, MAX_LINE_BYTES } from '../../shared/sessionhost/framing'
import {
  type HostInfo,
  FileEnvError,
  type Command,
  type CommandResult,
  type Result,
  type TerminalSize,
  type ViewerEvent
} from '../../shared/sessionhost/protocol'

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const STOP_REQUEST_MIN_TIMEOUT_MS = 12_000

interface Pending {
  resolve: (result: Result) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}
export interface Attachment {
  resize(cols: number, rows: number): Promise<null>
  close(): void
  closed: Promise<void>
}

export class SessionClient {
  private reader = new LineReader(HANDSHAKE_BYTES)
  private readonly pending = new Map<number, Pending>()
  private identity!: HostInfo // Assigned during hello before connect returns the client.
  get hostInfo(): HostInfo {
    return this.identity
  }
  private nextId = 1
  private viewer: ((event: ViewerEvent) => void) | undefined
  private streams = new Set<SessionClient>()
  readonly closed: Promise<void>

  private constructor(
    private socket: Socket,
    private path: string,
    private token: string,
    private timeoutMs: number
  ) {
    this.closed = new Promise((resolve) =>
      socket.once('close', () => {
        this.fail(new Error('Session host disconnected'))
        resolve()
      })
    )
    socket.on('error', (error) => this.fail(error))
    socket.on('data', (chunk: Buffer) => {
      for (const frame of this.reader.frames(chunk)) {
        if ('error' in frame) {
          this.fail(new Error(frame.error))
          socket.destroy()
          return
        }
        const message = frame.value
        if ('event' in message) {
          this.viewer?.(message as unknown as ViewerEvent)
          continue
        }
        if (message.id === undefined && message.ok === false) {
          this.fail(new Error(String(message.error ?? 'Invalid response')))
          continue
        }
        const id = message.id ?? 0 // The initial hello has no request id.
        if (typeof id !== 'number') continue
        const pending = this.pending.get(id)
        if (!pending) continue
        this.pending.delete(id)
        clearTimeout(pending.timer)
        if (message.ok === true) pending.resolve(message.result as Result)
        else {
          const reason = String(message.error ?? 'Invalid response')
          pending.reject(message.code === 'env-from-file' ? new FileEnvError(reason) : new Error(reason))
        }
      }
    })
  }
  static async connect(
    path: string,
    token: string,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    handshakeTimeoutMs = HANDSHAKE_MS
  ): Promise<SessionClient> {
    checkSocketPath(path)
    const socket = createConnection({ path })
    const client = new SessionClient(socket, path, token, timeoutMs)
    const handshakeMs = Math.max(1, Math.min(handshakeTimeoutMs, HANDSHAKE_MS))
    const deadline = setTimeout(() => socket.destroy(new Error('Session host authentication timed out')), handshakeMs)
    try {
      client.identity = await authenticateClient(token, (line) => client.exchange(0, line, handshakeMs))
      client.reader.limit = MAX_LINE_BYTES
      return client
    } catch (error) {
      client.close()
      throw error
    } finally {
      clearTimeout(deadline)
    }
  }
  private fail(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.reject(error)
    }
    this.pending.clear()
  }
  private exchange(id: number, message: object, timeoutMs = this.timeoutMs): Promise<Result> {
    if (this.socket.destroyed || this.socket.writableEnded)
      return Promise.reject(new Error('Session host disconnected'))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Session host request timed out'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.socket.write(encodeLine(message))
    })
  }
  request<C extends Exclude<Command, { op: 'attach' }>>(
    command: C,
    budgetMs = this.timeoutMs
  ): Promise<CommandResult<C>> {
    // Older v3 hosts strip unknown launch fields. Check their signed hello before writing to the pipe.
    // This can happen with development or copied builds. Windows setup requires both the app and
    // its host to stop, so an installed update always starts a new host.
    if ('launch' in command && Object.keys(command.launch.envFromFile ?? {}).length && !this.hostInfo.envFromFile) {
      return Promise.reject(
        new FileEnvError(
          'This session host cannot read environment variables from files. ' +
            'Choose File > Quit and Close All Panes, then start the app again. This closes every pane.'
        )
      )
    }
    const id = this.nextId++
    const timeoutMs =
      command.op === 'kill' || command.op === 'respawn' ? Math.max(budgetMs, STOP_REQUEST_MIN_TIMEOUT_MS) : budgetMs
    return this.exchange(id, { ...command, id }, timeoutMs) as Promise<CommandResult<C>>
  }

  async cancelPublication(): Promise<void> {
    await this.request({ op: 'cancelPublication' })
  }

  async acknowledgePublication(): Promise<void> {
    if ((await this.request({ op: 'acknowledgePublication' })) !== null)
      throw new Error('Invalid publication acknowledgement')
  }

  // JSON carries raw bytes as base64. xterm keyboard text uses UTF-8.
  input(name: string, data: string | Uint8Array): Promise<null> {
    return this.request({ op: 'input', name, base64: Buffer.from(data).toString('base64') })
  }

  async attach(name: string, onEvent: (event: ViewerEvent) => void, size?: TerminalSize): Promise<Attachment> {
    const stream = await SessionClient.connect(this.path, this.token, this.timeoutMs)
    if (this.socket.destroyed) {
      stream.close()
      throw new Error('Session host disconnected')
    }
    this.streams.add(stream)
    void stream.closed.then(() => this.streams.delete(stream))
    stream.viewer = onEvent
    try {
      const id = stream.nextId++
      await stream.exchange(id, { id, op: 'attach', name, cols: size?.cols, rows: size?.rows })
      return {
        resize: (cols, rows) => stream.request({ op: 'resize', name, cols, rows }),
        close: () => stream.close(),
        closed: stream.closed
      }
    } catch (error) {
      stream.close()
      throw error
    }
  }
  close(): void {
    this.socket.destroy()
    for (const stream of this.streams) stream.close()
  }
}
