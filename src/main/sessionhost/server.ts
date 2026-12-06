import { boundedWriter, PendingHandshakes, HANDSHAKE_BYTES, QUEUE_BYTES } from './limits'
import { HostHandshake } from './auth'
import { createServer, type Socket } from 'node:net'
import { SessionHost, type Viewer } from './core'
import { listenLocal } from './socket'
import { encodeLine, LineReader, MAX_LINE_BYTES } from '../../shared/sessionhost/framing'
import {
  PROTOCOL_VERSION,
  FileEnvError,
  type HostInfo,
  requestSchema,
  requestId,
  type Command,
  type Reply
} from '../../shared/sessionhost/protocol'

type Writer = Pick<Socket, 'writableLength' | 'destroyed' | 'writableEnded'> & {
  write: (line: string, done?: () => void) => unknown
}
export function socketViewer(socket: Writer, end: (line?: string) => void, limit = QUEUE_BYTES): Viewer {
  const write = boundedWriter(socket, limit)
  let dropped = false
  return {
    send(event) {
      if (dropped || socket.destroyed || socket.writableEnded) return false
      const line = encodeLine(event)
      const bytes = Buffer.byteLength(line)
      if (event.event === 'snapshot') {
        if (bytes - 1 > MAX_LINE_BYTES) throw new Error('Snapshot exceeds line limit')
        socket.write(line)
        return true
      }
      if (!write(line)) {
        dropped = true
        end(encodeLine({ event: 'overflow' }))
        return false
      }
      return true
    },
    close: () => end()
  }
}

interface ReplyWriter {
  readonly draining: Promise<void> | undefined
  send(message: Reply): void
}
export function replyWriter(socket: Socket, limit = QUEUE_BYTES): ReplyWriter {
  let draining: Promise<void> | undefined
  return {
    get draining() {
      return draining
    },
    send(message: Reply): void {
      if (socket.destroyed || socket.writableEnded) return
      let line = encodeLine(message)
      if (Buffer.byteLength(line) > limit) {
        line = encodeLine({
          id: message.id,
          ok: false,
          error: 'Result exceeds ' + limit / (1024 * 1024) + ' MiB reply limit'
        })
      }
      if (socket.write(line) || draining) return
      draining = new Promise<void>((resolve) => {
        const stalled = (): void => {
          socket.destroy()
        }
        const finish = (): void => {
          socket.off('drain', finish).off('close', finish).off('timeout', stalled)
          if (!socket.writableEnded) socket.setTimeout(0)
          draining = undefined
          resolve()
        }
        socket.once('drain', finish).once('close', finish)
        // net.Socket suppresses its idle timeout while a native write is making progress.
        socket.setTimeout(5000, stalled)
      })
    }
  }
}

type ShutdownReply = (result: Reply) => void
function serve(
  socket: Socket,
  host: SessionHost,
  token: string,
  info: HostInfo,
  onAuthenticated: () => void,
  checkPublication: (op: Command['op']) => void,
  shutdown: (ack: ShutdownReply) => void
): void {
  const reader = new LineReader(HANDSHAKE_BYTES)
  const replies = replyWriter(socket)
  const reply = replies.send
  const handshake = new HostHandshake(token, info)
  let attaching: Promise<() => void> | undefined
  let shutdownRequested = false
  let attached: { viewer: Viewer; detach: () => void } | undefined
  function end(line?: string): void {
    if (socket.destroyed || socket.writableEnded) return
    // On the requesting connection, flush the shutdown reply after the viewer's exit.
    if (shutdownRequested && line === undefined) return
    socket.end(line ?? '')
    // A peer that never drains cannot keep the final notification or its queue alive forever.
    socket.setTimeout(1000, () => socket.destroy())
  }

  async function handle(value: Record<string, unknown>): Promise<void> {
    const parsed = requestSchema.safeParse(value)
    if (!parsed.success) {
      const id = requestId.safeParse(value.id)
      reply({ ok: false, id: id.success ? id.data : undefined, error: 'Invalid request' })
      return
    }
    const request = parsed.data
    try {
      checkPublication(request.op)
      if (request.op === 'acknowledgePublication') {
        reply({ id: request.id, ok: true, result: null })
      } else if (request.op === 'shutdown' || request.op === 'cancelPublication') {
        shutdownRequested = true
        shutdown((result) => reply({ ...result, id: request.id }))
      } else if (request.op === 'attach') {
        while (attaching) await attaching.catch(() => {})
        if (attached) throw new Error('Connection already has a viewer')
        const viewer = socketViewer(socket, (line) => {
          if (!attached) reply({ ok: false, id: request.id, error: 'Viewer dropped during attach' })
          end(line)
        })
        const { cols, rows } = request
        const size = cols !== undefined && rows !== undefined ? { cols, rows } : undefined
        try {
          attaching = host.attach(request.name, viewer, size)
          attached = { viewer, detach: await attaching }
        } finally {
          attaching = undefined
        }
        if (socket.destroyed || socket.writableEnded) attached.detach()
        reply({ id: request.id, ok: true, result: null })
      } else {
        if (request.op === 'resize' && attaching) await attaching
        const result = await host.run(request, attached?.viewer)
        reply({ id: request.id, ok: true, result })
      }
    } catch (error) {
      reply({
        id: request.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof FileEnvError && { code: error.code })
      })
    }
  }
  socket.on('error', () => socket.destroy())
  socket.on('close', () => attached?.detach())
  async function readRequests(): Promise<void> {
    // Allow a census alongside a pending kill, but bound the number of results a stalled
    // connection can produce. Leave subsequent requests in the readable stream until drain.
    const inFlight = new Set<Promise<void>>()
    for await (const chunk of socket) {
      for (const frame of reader.frames(chunk)) {
        if (inFlight.size >= 4) await Promise.race(inFlight)
        if (replies.draining) await replies.draining
        if (socket.writableEnded || socket.destroyed) break
        if (!handshake.authenticated) {
          const result = 'error' in frame ? ({ ok: false, error: frame.error } as const) : handshake.accept(frame.value)
          if (!result.ok) {
            end(encodeLine(result))
            break
          }
          if (handshake.authenticated) {
            reader.limit = MAX_LINE_BYTES
            onAuthenticated()
          }
          reply(result)
        } else if ('error' in frame) reply({ ok: false, error: frame.error })
        else {
          const task = handle(frame.value)
          inFlight.add(task)
          void task.finally(() => inFlight.delete(task))
        }
      }
      if (replies.draining) await replies.draining
    }
  }
  void readRequests().catch(() => socket.destroy())
}

interface ServerOptions {
  folderId?: string
  socket: string
  token: string
  exitWhenEmpty?: boolean
  scrollback?: number
  publicationMs?: number
  snapshotHistory?: number
}
export interface RunningServer {
  close(): Promise<void>
  closed: Promise<void>
}
export async function startServer(options: ServerOptions): Promise<RunningServer> {
  if (!options.token) throw new Error('Empty session host token')
  const info: HostInfo = {
    protocol: PROTOCOL_VERSION,
    hostPid: process.pid,
    startedAt: Math.max(0, Date.now()),
    folderId: options.folderId,
    envFromFile: true
  }
  const pendingHandshakes = new PendingHandshakes()
  const sockets = new Set<Socket>()
  const shutdownReplies: ShutdownReply[] = []
  let stopping = false
  const host = new SessionHost({
    scrollback: options.scrollback,
    snapshotHistory: options.snapshotHistory,
    onEmpty: () => {
      // Let the triggering kill/release reply drain, and account for creates already in flight.
      if (options.exitWhenEmpty)
        setImmediate(() => {
          if (!stopping && host.emptyAfterUse) void close()
        })
    }
  })
  // Only an authenticated acknowledgement can turn a leased generation into a durable host.
  let expiresAt = options.publicationMs === undefined ? undefined : performance.now() + options.publicationMs
  let lease: NodeJS.Timeout | undefined
  function retire(): void {
    if (expiresAt === undefined || stopping) return
    void close()
  }
  function checkPublication(op: Command['op']): void {
    if (op === 'cancelPublication') {
      if (expiresAt === undefined) throw new Error('Host is already published')
      return
    }
    const acknowledging = op === 'acknowledgePublication'
    if (stopping && (acknowledging || expiresAt !== undefined)) throw new Error('Host is stopping')
    if (expiresAt === undefined) return
    if (performance.now() >= expiresAt) {
      retire()
      throw new Error('Host publication lease expired')
    }
    if (!acknowledging) throw new Error('Host publication acknowledgement required')
    clearTimeout(lease)
    expiresAt = undefined
  }
  const server = createServer((socket) => {
    const release = pendingHandshakes.admit(socket)
    if (!release) {
      const deadline = setTimeout(() => socket.destroy(), 1000)
      socket.once('close', () => clearTimeout(deadline))
      socket.on('error', () => socket.destroy())
      socket.resume()
      socket.end(encodeLine({ ok: false, error: 'Too many pending handshakes' }))
      return
    }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    serve(
      socket,
      host,
      options.token,
      expiresAt === undefined ? info : { ...info, publicationPending: true },
      release,
      checkPublication,
      (ack) => {
        shutdownReplies.push(ack)
        void close() // stop reports the outcome to the requester and to observers of closed
      }
    )
  })
  let finish!: () => void
  let fail!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => {
    finish = resolve
    fail = reject
  })
  function close(): Promise<void> {
    if (!stopping) {
      stopping = true
      clearTimeout(lease)
      void stop().then(finish, fail)
    }
    return closed
  }
  async function stop(): Promise<void> {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
    let result: Reply = { ok: true, result: null }
    try {
      await host.dispose()
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : String(error) }
      throw error
    } finally {
      for (const ack of shutdownReplies) ack(result)
      shutdownReplies.length = 0
      for (const socket of sockets) {
        socket.end()
        socket.setTimeout(1000, () => socket.destroy())
      }
      await stopped
    }
  }
  // Remote shutdown may finish before the local owner subscribes. Keep its rejection
  // available on closed while the requester also receives the error on the wire.
  void closed.catch(() => {})
  await listenLocal(server, options.socket)
  if (expiresAt !== undefined) lease = setTimeout(retire, Math.max(1, Math.ceil(expiresAt - performance.now()))).unref()
  return { close, closed }
}
