import { setTimeout as delay } from 'node:timers/promises'
import {
  requestSchema,
  type Command,
  type Launch,
  type Result,
  type RespawnInfo,
  type SessionInfo,
  type TerminalSize,
  type ViewerEvent
} from '../../shared/sessionhost/protocol'
import { namedKey, pasteBytes } from '../../shared/sessionhost/input'
import { Screen, RESPAWN_RESET, spawnProgram, type Program, type ProgramExit, type Spawn } from './terminal'

export interface Viewer {
  send(event: ViewerEvent): boolean // false when the transport has dropped the viewer
  close(): void
}
class ProgramExitTimeout extends Error {}

interface Generation {
  launch: Launch
  program: Program
  exit: ProgramExit | null
  disposed: boolean
  stopping?: true
}
interface Session {
  name: string
  serial: number
  createdAt: number
  retained: boolean
  screen: Screen
  viewers: Map<Viewer, { size?: TerminalSize; detaching?: boolean }>
  current: Generation
  exit: ProgramExit | null
}
interface Options {
  platform?: NodeJS.Platform
  spawn?: Spawn
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  scrollback?: number
  snapshotHistory?: number
  onEmpty?: () => void
}
type Operation = Exclude<Command, { op: 'attach' | 'shutdown' | 'acknowledgePublication' | 'cancelPublication' }>
type NamedOperation = Exclude<Operation, { op: 'census' }>

export class SessionHost {
  private sessions = new Map<string, Session>()
  private tails = new Map<string, Promise<void>>()
  private serial = 0
  private pendingCreates = 0
  private respawns = new Set<Promise<RespawnInfo>>()

  get emptyAfterUse(): boolean {
    return this.serial > 0 && this.sessions.size === 0 && this.pendingCreates === 0
  }
  private disposing?: Promise<void>
  private readonly spawn: Spawn
  private readonly elapsed: () => number
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly history: number

  constructor(private options: Options = {}) {
    this.spawn = options.spawn ?? spawnProgram
    this.now = options.now ?? Date.now
    this.elapsed = options.now ?? (() => performance.now())
    this.sleep = options.sleep ?? delay
    this.history = Math.min(5000, Math.max(0, options.snapshotHistory ?? 5000))
  }

  // PTY callbacks share the command queue. A snapshot cannot race a parse or a viewer broadcast.
  private ordered<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    const operation = (this.tails.get(name) ?? Promise.resolve()).then(fn)
    const tail = operation.then(
      () => {},
      () => {}
    )
    this.tails.set(name, tail)
    void tail.then(() => {
      if (this.tails.get(name) === tail) this.tails.delete(name)
    })
    return operation
  }
  private info(s: Session, generation = s.current): SessionInfo {
    const exit = s.current === generation ? (s.exit ?? generation.exit) : generation.exit
    return {
      name: s.name,
      serial: s.serial,
      pid: generation.program.pid > 0 ? generation.program.pid : null,
      createdAt: s.createdAt,
      dead: !!exit,
      ...(generation.stopping ? { stopping: generation.stopping } : {}),
      exitCode: exit?.exitCode ?? null,
      signal: exit?.signal ?? null,
      cols: s.screen.term.cols,
      rows: s.screen.term.rows,
      viewers: s.viewers.size
    }
  }
  private send(s: Session, event: ViewerEvent, except?: Viewer): void {
    for (const [viewer, state] of s.viewers) {
      if (!state.detaching && viewer !== except && !viewer.send(event)) this.detach(s, viewer)
    }
  }
  private detach(s: Session, viewer: Viewer): void {
    const state = s.viewers.get(viewer)
    if (!state || state.detaching) return
    state.detaching = true
    // Apply departures in order so the final viewer leaves its own dimensions behind.
    void this.ordered(s.name, async () => {
      if (this.sessions.get(s.name) !== s) return
      if (state.size) await s.screen.flush()
      s.viewers.delete(viewer)
      if (state.size) this.updateSize(s)
    })
  }
  private updateSize(s: Session, fallback?: TerminalSize, joining?: Viewer): void {
    let cols = Infinity,
      rows = Infinity
    for (const { size } of s.viewers.values()) {
      if (size) {
        cols = Math.min(cols, size.cols)
        rows = Math.min(rows, size.rows)
      }
    }
    if (cols === Infinity) {
      if (!fallback) return
      cols = fallback.cols
      rows = fallback.rows
    }
    const { term } = s.screen
    if (term.cols === cols && term.rows === rows) return
    if (!s.exit && !s.current.disposed) s.current.program.resize(cols, rows)
    term.resize(cols, rows)
    this.send(s, { event: 'resize', cols, rows }, joining)
  }
  private disposeProgram(g: Generation, exited = !!g.exit): void {
    if (g.disposed) return
    g.disposed = true
    g.program.dispose(exited)
  }
  private wire(s: Session, g: Generation): void {
    const current = (): boolean => this.sessions.get(s.name) === s && s.current === g && !s.exit
    g.program.onData((data) => {
      void this.ordered(s.name, () => {
        if (!current()) return
        s.screen.term.write(data)
        this.send(s, { event: 'data', data })
      })
    })
    const finish = async (exit: ProgramExit): Promise<void> => {
      if (!current()) return
      s.exit = exit
      this.send(s, { event: 'exit', exitCode: exit.exitCode, signal: exit.signal ?? null })
      if (!s.retained) await this.remove(s)
    }
    g.program.onExit((exit) => {
      if (g.exit) return
      g.exit = exit
      this.disposeProgram(g)
      void this.ordered(s.name, () => finish(exit))
    })
    g.program.onError(() => {
      void this.ordered(s.name, async () => {
        if (!current()) return
        try {
          await this.stopProgram(g, s.name)
        } finally {
          await finish({ exitCode: -1 })
        }
      })
    })
  }
  private launch(launch: Launch, cols: number, rows: number): Generation {
    return { launch: structuredClone(launch), program: this.spawn(launch, cols, rows), exit: null, disposed: false }
  }
  private async waitPid(g: Generation): Promise<void> {
    const deadline = this.elapsed() + 3000
    while (!g.exit && !(g.program.pid > 0) && this.elapsed() < deadline)
      await this.sleep(Math.min(50, deadline - this.elapsed()))
  }

  private async stopProgram(g: Generation, name: string): Promise<void> {
    const start = this.elapsed()
    const timeoutMs = g.program.forceKill ? 7000 : 5000
    const deadline = start + timeoutMs
    let escalated = false
    const gone = !!g.exit || g.program.hasExited()
    this.disposeProgram(g, gone)
    if (gone) return
    // The physical exit flag is set directly by onExit, outside the per-session queue.
    // Windows sometimes delivers no callback after kill, so also observe the process itself.
    while (!g.exit && !g.program.hasExited()) {
      const remaining = deadline - this.elapsed()
      if (remaining <= 0)
        throw new ProgramExitTimeout(
          'Program in session ' + name + ' did not exit within ' + timeoutMs / 1000 + ' seconds'
        )
      if (!escalated && this.elapsed() - start >= 5000 && g.program.forceKill) {
        escalated = true
        g.program.forceKill()
        continue
      }
      await this.sleep(Math.min(25, remaining))
    }
  }

  private async remove(s: Session): Promise<void> {
    if (this.sessions.get(s.name) !== s) return
    s.current.stopping = true
    try {
      await this.stopProgram(s.current, s.name)
    } finally {
      this.sessions.delete(s.name)
      if (!s.exit) this.send(s, { event: 'exit', exitCode: null, signal: null })
      for (const viewer of s.viewers.keys()) viewer.close()
      s.viewers.clear()
      s.screen.term.dispose()
      if (this.emptyAfterUse && !this.disposing) this.options.onEmpty?.()
    }
  }

  async run(operation: Operation, viewer?: Viewer): Promise<Result> {
    if (this.disposing) throw new Error('Host is stopping')
    // Parse before queueing so the submitted launch is independent of caller-owned arrays and env.
    const command = requestSchema.parse({ ...operation, id: 1 }) as Operation
    if (command.op === 'census') return Array.from(this.sessions.values(), (s) => this.info(s))
    if (command.op === 'respawn') {
      const pending = this.respawn(command)
      this.respawns.add(pending)
      try {
        return await pending
      } finally {
        this.respawns.delete(pending)
      }
    }
    if (command.op !== 'create') return this.ordered(command.name, () => this.execute(command, viewer))
    this.pendingCreates++
    try {
      return await this.ordered(command.name, () => this.execute(command))
    } finally {
      this.pendingCreates--
      if (this.emptyAfterUse && !this.disposing) this.options.onEmpty?.()
    }
  }
  private async respawn(command: Extract<Command, { op: 'respawn' }>): Promise<RespawnInfo> {
    const { session, previous, oldPid, next } = await this.ordered(command.name, async () => {
      const session = this.sessions.get(command.name)
      if (!session) throw new Error('Unknown session')
      await session.screen.flush()
      const { term } = session.screen
      // A synchronous launch failure leaves the old program and screen usable.
      const next = this.launch(command.launch, term.cols, term.rows)
      const previous = session.current
      const oldPid = previous.program.pid
      session.current = next
      session.retained = true
      session.exit = null
      this.wire(session, next)
      term.write(RESPAWN_RESET)
      this.send(session, { event: 'respawn', data: RESPAWN_RESET })
      return { session, previous, oldPid, next }
    })

    // Only this request waits for the retired program. The replacement already owns the screen.
    let lingeringPid: number | null | undefined
    try {
      await this.stopProgram(previous, command.name)
    } catch (error) {
      if (!(error instanceof ProgramExitTimeout)) {
        await this.ordered(command.name, async () => {
          if (session.current === next) await this.remove(session)
        })
        throw error
      }
      const pid = oldPid > 0 ? oldPid : previous.program.pid
      lingeringPid = pid > 0 ? pid : null
    }
    await this.waitPid(next)
    return { ...this.info(session, next), ...(lingeringPid === undefined ? {} : { lingeringPid }) }
  }

  private async execute(command: Exclude<NamedOperation, { op: 'respawn' }>, viewer?: Viewer): Promise<Result> {
    const s = this.sessions.get(command.name)
    if (command.op === 'create') {
      if (s) throw new Error('Session already exists')
      const screen = new Screen(command.cols, command.rows, this.options.scrollback)
      let current: Generation
      try {
        current = this.launch(command.launch, command.cols, command.rows)
      } catch (error) {
        screen.term.dispose()
        throw error
      }
      const session: Session = {
        name: command.name,
        serial: ++this.serial,
        createdAt: this.now(),
        screen,
        current,
        retained: true,
        exit: null,
        viewers: new Map()
      }
      this.sessions.set(command.name, session)
      // ConPTY answers terminal queries itself. On POSIX the headless screen owns the reply.
      if ((this.options.platform ?? process.platform) !== 'win32') {
        screen.term.onData((reply) => {
          const generation = session.current
          if (!generation.disposed && !generation.exit && !session.exit) generation.program.writeQueryReply(reply)
        })
      }
      this.wire(session, current)
      await this.waitPid(current)
      return this.info(session)
    }
    if (command.op === 'kill' || command.op === 'release') {
      if (!s) return null
      s.retained = false
      if (command.op === 'kill' || s.exit) await this.remove(s)
      return null
    }
    if (!s) throw new Error('Unknown session')
    if (command.op === 'describe') return { ...this.info(s), launch: structuredClone(s.current.launch) }
    const { term } = s.screen
    if (command.op === 'input') {
      if (s.exit || s.current.exit) throw new Error('dead')
      s.current.program.write(Buffer.from(command.base64, 'base64'))
      return null
    }
    await s.screen.flush()
    switch (command.op) {
      case 'capture':
        return s.screen.capture(command.history)
      case 'resize': {
        const size = { cols: command.cols, rows: command.rows }
        if (!viewer) {
          this.updateSize(s, size)
          break
        }
        const state = s.viewers.get(viewer)
        if (!state) throw new Error('Viewer is not attached to this session')
        const previous = state.size
        state.size = size
        try {
          this.updateSize(s)
        } catch (error) {
          state.size = previous
          throw error
        }
        break
      }
      case 'paste':
      case 'key': {
        if (s.exit || s.current.exit) throw new Error('dead')
        const bytes =
          command.op === 'paste'
            ? pasteBytes(command.text, term.modes.bracketedPasteMode)
            : namedKey(command.key, term.modes.applicationCursorKeysMode)
        if (bytes) s.current.program.write(bytes)
        break
      }
    }
    return null
  }

  async attach(name: string, viewer: Viewer, size?: TerminalSize): Promise<() => void> {
    if (this.disposing) throw new Error('Host is stopping')
    return this.ordered(name, async () => {
      const s = this.sessions.get(name)
      if (!s) throw new Error('Unknown session')
      await s.screen.flush()
      const { term } = s.screen
      const previousSize = { cols: term.cols, rows: term.rows }
      s.viewers.set(viewer, { size })
      try {
        // Existing viewers see the resize. The new viewer's first frame is a snapshot at that size.
        if (size) this.updateSize(s, undefined, viewer)
        if (
          !viewer.send({
            event: 'snapshot',
            data: s.screen.snapshot(this.history),
            cols: term.cols,
            rows: term.rows
          }) ||
          (s.exit && !viewer.send({ event: 'exit', exitCode: s.exit.exitCode, signal: s.exit.signal ?? null }))
        )
          throw new Error('Viewer dropped during attach')
      } catch (error) {
        s.viewers.delete(viewer)
        if (size) this.updateSize(s, previousSize)
        throw error
      }
      return () => this.detach(s, viewer)
    })
  }
  dispose(): Promise<void> {
    this.disposing ??= this.disposeAll()
    return this.disposing
  }

  private async disposeAll(): Promise<void> {
    await Promise.allSettled(this.respawns)
    await Promise.all(this.tails.values())
    const results = await Promise.allSettled(
      Array.from(this.sessions.values(), (s) => this.ordered(s.name, () => this.remove(s)))
    )
    const errors = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    if (errors.length) throw new AggregateError(errors, errors.map(String).join(', '))
  }
}
