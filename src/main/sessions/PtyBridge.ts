import * as pty from 'node-pty'
import { homedir } from 'node:os'
import { tmuxSocket, isPaneLive as tmuxHasSession } from './backend'
import { shouldReattach, HEAL_MAX_ATTEMPTS, HEAL_BACKOFF_MS, HEAL_WINDOW_MS } from '@shared/sessions/reattach'
import { appendRenderedTail, boundLastOutput } from './blackbox'
import { classifySpawnFailure, type SpawnFailureKind } from '@shared/sessions/spawnFailure'
import { VIEWER_UTF8_FLAG, viewerAttachArgs } from '@shared/sessions/viewerAttach'

type DataCb = (sessionId: string, data: string, viewerId: string) => void
export interface PtyExitSnapshot {
  exitCode: number
  output: string
}
type ExitCb = (sessionId: string, snapshot: PtyExitSnapshot) => void

/** A viewer attach that could not produce a live client — reported, never a silent blank pane. */
export interface ViewerFailure {
  reason: string
  kind: SpawnFailureKind
}
export type AttachResult = { ok: true } | ({ ok: false } & ViewerFailure)
type ViewerFailedCb = (sessionId: string, failure: ViewerFailure, viewerId: string) => void

export type ViewerPty = Pick<pty.IPty, 'onData' | 'onExit' | 'write' | 'resize' | 'kill'>
export type ViewerPtyFactory = (tmuxName: string, cols: number, rows: number) => ViewerPty

interface ClientRecord {
  client: ViewerPty
  generation: number
  exited: Promise<void>
  resolveExited: () => void
}

export class PtyBridge {
  private clients = new Map<string, ClientRecord>()
  // Each physical client gets its own generation so late data or exit events cannot affect its
  // replacement under the same session ID.
  private nextGeneration = 0
  // Wall-clock of the last output each pane produced — the real "is this agent doing anything"
  // signal (the DB's last_seen_at only moves on status changes). In-memory: activity is ephemeral,
  // and after a restart there's no live output to have missed.
  private lastActivity = new Map<string, number>()
  // Attach geometry kept per session so a self-heal re-attach (see handleClientExit) can reconnect
  // with the same size the renderer last asked for, without a round-trip to the renderer.
  private attachInfo = new Map<string, { tmuxName: string; cols: number; rows: number; viewerId: string }>()
  // Bounded copy of output already sent to xterm. The normal exit path prefers tmux capture-pane,
  // but a fast session death can remove the pane before that command runs, so this preserves the
  // same final words the operator just saw without turning Vibechemy into a recorder.
  private renderedTails = new Map<string, string>()
  // Heal budget per session: how many re-attaches we've spent, and when the last one fired, so
  // fast flapping is capped (HEAL_MAX_ATTEMPTS per HEAL_WINDOW_MS) while a long-lived pane that
  // dies once, months later, still gets a fresh budget.
  private healAttempts = new Map<string, { count: number; at: number }>()
  // Set once on disposeAll (app quitting): blocks any in-flight scheduled heal from spawning a
  // brand-new attach client while the app is tearing down.
  private disposed = false
  // Failures the renderer did not ask for synchronously (the self-heal re-attach). The IPC layer
  // wires this to push an in-pane error; until wired, failures are still logged, never swallowed.
  onViewerFailed: ViewerFailedCb = (sessionId, failure) => console.warn(`[pty attach] ${sessionId}: ${failure.reason}`)

  constructor(
    private onData: DataCb,
    private onExit: ExitCb,
    private now: () => number = () => Date.now(),
    // Injected so the bridge can ask tmux "is the SESSION still alive?" when a client dies — the
    // signal that separates an involuntary client death (heal it) from a real session death (let
    // the normal exit path tombstone it). Defaults to the real tmux has-session; overridable in tests.
    private hasSessionFn: (tmuxName: string) => Promise<boolean> = tmuxHasSession,
    // Overridable scheduler so the self-heal backoff is unit-testable without real time. Unref'd so
    // a pending heal never holds the process open during quit (matches tmux.ts sendKeys).
    private schedule: (fn: () => void, ms: number) => void = (fn, ms) => {
      const h = setTimeout(fn, ms)
      if (typeof h.unref === 'function') h.unref()
    },
    private createViewer: ViewerPtyFactory = (tmuxName, cols, rows) =>
      // Must attach on OUR socket, or it'll talk to the user's default tmux server. -u + the
      // window-size reclaim: see shared/sessions/viewerAttach.ts.
      pty.spawn('tmux', [VIEWER_UTF8_FLAG, '-L', tmuxSocket(), ...viewerAttachArgs(tmuxName)], {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: homedir(),
        env: process.env as Record<string, string>
      })
  ) {}

  attach(sessionId: string, tmuxName: string, cols: number, rows: number, viewerId?: string): AttachResult {
    if (this.disposed) return { ok: false, reason: 'Vibechemy is shutting down', kind: 'unknown' }
    if (this.clients.has(sessionId)) return { ok: true } // no double-attach: one client per session, always
    const firstAttach = !this.attachInfo.has(sessionId)
    const generation = ++this.nextGeneration
    const effectiveViewerId = viewerId ?? `pty-${generation}`
    this.attachInfo.set(sessionId, { tmuxName, cols, rows, viewerId: effectiveViewerId })
    if (firstAttach) this.renderedTails.set(sessionId, '')
    let client: ViewerPty
    try {
      client = this.createViewer(tmuxName, cols, rows)
    } catch (error) {
      // node-pty throws an errno-less "posix_spawnp failed." when the Mac-wide pty table is full.
      // Hand the caller a typed failure — before this, the pane simply stayed blank.
      // A failed FIRST attach leaves nothing behind. A failed re-attach (self-heal, Retry) keeps the
      // session's identity and the tail the earlier viewer rendered, so the blackbox still has the
      // operator's last-seen words and a later attach continues that tail instead of restarting it.
      if (firstAttach) {
        this.attachInfo.delete(sessionId)
        this.renderedTails.delete(sessionId)
      }
      const reason = error instanceof Error ? error.message : String(error)
      return { ok: false, reason, kind: classifySpawnFailure(reason) }
    }
    let resolveExited!: () => void
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve
    })
    const record: ClientRecord = { client, generation, exited, resolveExited }
    client.onData((d) => {
      if (this.clients.get(sessionId)?.generation !== generation) return
      this.renderedTails.set(sessionId, appendRenderedTail(this.renderedTails.get(sessionId) ?? '', d))
      this.lastActivity.set(sessionId, this.now())
      this.onData(sessionId, d, effectiveViewerId)
    })
    client.onExit((event) => {
      resolveExited()
      if (this.clients.get(sessionId)?.generation !== generation) return
      this.clients.delete(sessionId)
      void this.handleClientExit(sessionId, event.exitCode)
    })
    this.clients.set(sessionId, record)
    return { ok: true }
  }

  /**
   * A current pty attach client just exited involuntarily. Deliberate detach/app-quit invalidates
   * the physical generation before kill and never enters here. Decide between a real session death
   * (let the caller tombstone it) and a still-alive session (self-heal after a short backoff).
   */
  private async handleClientExit(sessionId: string, exitCode: number): Promise<void> {
    const info = this.attachInfo.get(sessionId)
    let sessionAlive: boolean
    try {
      sessionAlive = info ? await this.hasSessionFn(info.tmuxName) : false
    } catch (error) {
      // Keep the viewer's tail and identity: an unreadable probe is not an observed death.
      console.warn('[pty liveness]', error)
      return
    }
    if (this.disposed || this.attachInfo.get(sessionId) !== info || this.clients.has(sessionId)) return
    const prev = this.healAttempts.get(sessionId)
    // Deaths within the window share one budget; older attempts are stale → start fresh.
    const attempts = prev && this.now() - prev.at < HEAL_WINDOW_MS ? prev.count : 0
    if (info && shouldReattach({ deliberate: false, sessionAlive, attempts, max: HEAL_MAX_ATTEMPTS })) {
      this.healAttempts.set(sessionId, { count: attempts + 1, at: this.now() })
      this.schedule(() => {
        // Bail if, during the backoff: the app started quitting (disposed), a remount already
        // re-attached (clients.has), OR the pane was deliberately closed/hidden — detach()/
        // disposeAll() delete attachInfo, whose absence revokes this scheduled heal and avoids
        // re-attaching a ghost pane (leaked client with no viewer).
        if (this.disposed || this.clients.has(sessionId) || this.attachInfo.get(sessionId) !== info) return
        // Re-check right before spawning — the session may have died during the backoff.
        void this.hasSessionFn(info.tmuxName)
          .then((alive) => {
            if (this.disposed || this.clients.has(sessionId) || this.attachInfo.get(sessionId) !== info) return
            if (!alive) return this.finishExit(sessionId, exitCode) // died during backoff → normal tombstone path
            const r = this.attach(sessionId, info.tmuxName, info.cols, info.rows, info.viewerId)
            if (!r.ok) this.onViewerFailed(sessionId, { reason: r.reason, kind: r.kind }, info.viewerId)
          })
          .catch((error: unknown) => {
            const reason = error instanceof Error ? error.message : String(error)
            this.onViewerFailed(sessionId, { reason, kind: classifySpawnFailure(reason) }, info.viewerId)
          })
      }, HEAL_BACKOFF_MS)
      return
    }
    // Not healable (session gone, or heal budget exhausted): run the normal exit path. A gone
    // session gets tombstoned; an exhausted-but-alive session settles blank rather than looping.
    this.finishExit(sessionId, exitCode)
  }

  private finishExit(sessionId: string, exitCode: number): void {
    const output = boundLastOutput(this.renderedTails.get(sessionId) ?? '')
    this.lastActivity.delete(sessionId)
    this.attachInfo.delete(sessionId)
    this.healAttempts.delete(sessionId)
    this.renderedTails.delete(sessionId)
    this.onExit(sessionId, { exitCode, output })
  }

  /** Wall-clock of this pane's last output, or undefined if it has produced none this session. */
  lastActivityAt(sessionId: string): number | undefined {
    return this.lastActivity.get(sessionId)
  }

  write(sessionId: string, data: string): void {
    this.clients.get(sessionId)?.client.write(data)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    // Keep the stored geometry current so a later self-heal re-attaches at the right size.
    const info = this.attachInfo.get(sessionId)
    if (info) {
      info.cols = cols
      info.rows = rows
    }
    try {
      this.clients.get(sessionId)?.client.resize(cols, rows)
    } catch (error) {
      // Usually a client that just exited. But a beta node-pty JS layer over a stale native binary
      // fails every resize with "Usage: pty.resize(fd, cols, rows)" — that must not be silent.
      console.warn(`[pty resize] ${sessionId} ${cols}x${rows}:`, error instanceof Error ? error.message : error)
    }
  }

  /** Detach the viewer and acknowledge its physical exit; the tmux session keeps running. */
  detach(sessionId: string): Promise<void> {
    const record = this.clients.get(sessionId)
    // Invalidate the generation BEFORE kill. Any synchronous/late data or exit callback from this
    // client is now stale, cannot reach the renderer, cannot delete a replacement, and cannot heal.
    this.clients.delete(sessionId)
    this.lastActivity.delete(sessionId)
    this.attachInfo.delete(sessionId)
    this.healAttempts.delete(sessionId)
    this.renderedTails.delete(sessionId)
    if (!record) return Promise.resolve()
    try {
      record.client.kill()
    } catch {
      record.resolveExited()
    }
    return record.exited
  }

  disposeAll(): void {
    this.disposed = true // block any in-flight heal from resurrecting a client during quit
    const records = [...this.clients.values()]
    this.clients.clear()
    this.lastActivity.clear()
    this.attachInfo.clear()
    this.healAttempts.clear()
    this.renderedTails.clear()
    for (const record of records) {
      try {
        record.client.kill()
      } catch {
        record.resolveExited()
      }
    }
  }
}
