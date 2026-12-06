/**
 * Stand-in for `PtyBridge`'s `node-pty` attach client, backed by the cross-platform
 * session host's attach stream (`SessionClient.attach` + `SessionClient.input`).
 *
 * `PtyBridge` (`src/main/sessions/PtyBridge.ts`) uses ONLY five members of `pty.IPty`:
 *   - `onData(listener)` (line 111)
 *   - `onExit(listener)` (line 117 — reads `event.exitCode`)
 *   - `write(data)` (line 189)
 *   - `resize(cols, rows)` (line 200)
 *   - `kill()` (lines 220, 237)
 * `PtyBridge` never reads `pid` (nor `cols`, `rows`, `process`, `clear`, `pause`, `resume`,
 * or `handleFlowControl`), so `HostViewerPty` exposes exactly those five members.
 *
 * How every exit case lands in `PtyBridge` (when `PtyBridge`'s `hasSessionFn` is
 * `hostTmuxApi.isPaneLive`, matching `PtyBridge.ts:3`'s `isPaneLive as tmuxHasSession`):
 *
 * 1. Viewer killed (`kill()` — deliberate `PtyBridge.detach()` or `disposeAll()`):
 *    Closes only this attach stream (the session keeps running) and emits `{ exitCode: 0 }`
 *    once the stream closes. `PtyBridge` invalidates the client generation and deletes
 *    `clients`/`attachInfo` BEFORE calling `kill()`, so `onExit` resolves `record.exited`
 *    (completing `await bridge.detach()`) and immediately bails on the generation check —
 *    `handleClientExit` never runs, no tombstone is emitted, and no self-heal is scheduled.
 *
 * 2. Session's program exited (host sends `{ event: 'exit', exitCode, signal }`):
 *    Emits `{ exitCode, signal }` once (after any preceding snapshot/data chunks) and closes
 *    the attach stream. The host marks `s.exit` synchronously before broadcasting `'exit'`,
 *    so `PtyBridge`'s `handleClientExit` calls `isPaneLive` → `false` → `finishExit()`
 *    tombstones the session with the program's exit code and the rendered output tail.
 *
 * 3. Session killed or removed (host deletes the session, sends `{ event: 'exit', exitCode: null,
 *    signal: null }` if still live, and closes viewers):
 *    Emits `{ exitCode: 1 }` (or the prior exit code if already dead) once. `PtyBridge`
 *    enters `handleClientExit` → `isPaneLive` returns `false` → `finishExit()` tombstones
 *    cleanly without scheduling a self-heal.
 *
 * 4. Connection to the host dropped (attach stream closes without `'exit'` or `kill()`, host
 *    sends `{ event: 'overflow' }`, or `client.attach()` rejects):
 *    Emits `{ exitCode: 1 }` once. `PtyBridge` enters `handleClientExit` and probes
 *    `isPaneLive`:
 *      - If only this viewer stream dropped (or overflowed) while the host and session are
 *        still alive, `isPaneLive` returns `true` → `shouldReattach` returns `true` →
 *        `PtyBridge` schedules a self-heal re-attach at the stored geometry (no tombstone).
 *      - If the host connection itself dropped, `isPaneLive` rejects → `PtyBridge.ts:137-140`
 *        catches the unreadable probe, logs `[pty liveness]`, and keeps `attachInfo` and
 *        `renderedTails` intact rather than falsely tombstoning a live session.
 *      - If `attach` failed because the session does not exist, `isPaneLive` returns `false`
 *        → `finishExit()` tombstones cleanly.
 *
 * Zero runtime imports, zero POSIX-only calls (cross-platform, Windows-safe).
 */
import type * as pty from 'node-pty'
import type { TerminalSize, ViewerEvent } from '@shared/sessionhost/protocol'
import type { Attachment, SessionClient } from '../sessionhost/client'

export type HostViewerClient = Pick<SessionClient, 'attach' | 'input'>
export type HostViewerPty = Pick<pty.IPty, 'onData' | 'onExit' | 'write' | 'resize' | 'kill'>

type PtyExitEvent = { exitCode: number; signal?: number }

function exitEventFromHost(exitCode: number | null, signal: number | null): PtyExitEvent {
  const sig = signal !== null && signal > 0 ? signal : undefined
  if (exitCode !== null) {
    return sig !== undefined ? { exitCode, signal: sig } : { exitCode }
  }
  if (sig !== undefined) {
    return { exitCode: 128 + sig, signal: sig }
  }
  return { exitCode: 1 }
}

/**
 * Create a synchronous `HostViewerPty` handle for `PtyBridge` backed by the session host's
 * attach stream. Begins attaching immediately at `size`, buffers any early output until a
 * data listener subscribes, queues early writes/resizes until attached, and fires `onExit`
 * exactly once across detach, program exit, session removal, overflow, or connection drop.
 */
export function createHostViewerPty(client: HostViewerClient, sessionName: string, size: TerminalSize): HostViewerPty {
  const dataListeners = new Set<(data: string) => void>()
  const exitListeners = new Set<(event: PtyExitEvent) => void>()
  const pendingData: string[] = []
  const pendingWrites: Array<string | Buffer> = []

  let attachment: Attachment | null = null
  let attached = false
  let killed = false
  let exitedEvent: PtyExitEvent | null = null
  let pendingResize: TerminalSize | null = null
  let resizing = false

  function emitData(chunk: string): void {
    if (killed || exitedEvent !== null || chunk.length === 0) return
    if (dataListeners.size === 0) {
      pendingData.push(chunk)
      return
    }
    for (const listener of [...dataListeners]) listener(chunk)
  }

  function emitExit(event: PtyExitEvent): void {
    if (exitedEvent !== null) return
    exitedEvent = event
    pendingWrites.length = 0
    pendingResize = null
    for (const listener of [...exitListeners]) listener(event)
  }

  function flushResize(): void {
    if (resizing || !attachment || !pendingResize || killed || exitedEvent !== null) return
    const next = pendingResize
    pendingResize = null
    resizing = true
    void attachment
      .resize(next.cols, next.rows)
      .catch(() => {})
      .finally(() => {
        resizing = false
        flushResize()
      })
  }

  function onEvent(event: ViewerEvent): void {
    if (killed || exitedEvent !== null) return
    switch (event.event) {
      case 'snapshot':
      case 'data':
      case 'respawn':
        emitData(event.data)
        break
      case 'resize':
        break
      case 'exit':
        attachment?.close()
        emitExit(exitEventFromHost(event.exitCode, event.signal))
        break
      case 'overflow':
        attachment?.close()
        emitExit({ exitCode: 1 })
        break
    }
  }

  void client
    .attach(sessionName, onEvent, size)
    .then((att) => {
      attachment = att
      void att.closed.then(() => {
        emitExit({ exitCode: killed ? 0 : 1 })
      })
      if (killed || exitedEvent !== null) {
        att.close()
        return
      }
      attached = true
      for (const chunk of pendingWrites.splice(0)) {
        void client.input(sessionName, chunk).catch(() => {})
      }
      flushResize()
    })
    .catch(() => {
      emitExit({ exitCode: killed ? 0 : 1 })
    })

  return {
    onData(listener) {
      dataListeners.add(listener)
      if (!killed && pendingData.length > 0) {
        for (const chunk of pendingData.splice(0)) listener(chunk)
      }
      return {
        dispose() {
          dataListeners.delete(listener)
        }
      }
    },

    onExit(listener) {
      if (exitedEvent !== null) {
        listener(exitedEvent)
        return { dispose: () => {} }
      }
      exitListeners.add(listener)
      return {
        dispose() {
          exitListeners.delete(listener)
        }
      }
    },

    write(data) {
      if (killed || exitedEvent !== null) return
      if (!attached) {
        pendingWrites.push(data)
        return
      }
      void client.input(sessionName, data).catch(() => {})
    },

    resize(cols, rows) {
      if (killed || exitedEvent !== null) return
      pendingResize = { cols, rows }
      if (attached) flushResize()
    },

    kill() {
      if (killed) return
      killed = true
      pendingData.length = 0
      pendingWrites.length = 0
      pendingResize = null
      attachment?.close()
    }
  }
}
