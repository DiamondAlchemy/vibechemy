import { homedir } from 'node:os'
import { renderPosixProgram } from '@shared/launch/posix'
import type { TmuxApi } from '../SessionManager'
import type { ContractBackend, Launch, Size, Viewer } from './types'

const IDLE_SCRIPT = 'setInterval(() => {}, 1 << 30)'

/** Build the command-line fragment expected by `TmuxApi.newDetachedSession` and `respawnPane`. */
export function tmuxApiLaunchCommand(launch: Launch): string {
  return renderPosixProgram({
    file: launch.file,
    args: launch.args,
    env: launch.env,
    unsetEnv: []
  })
}

export interface TmuxApiBackendOptions {
  api: TmuxApi
  /** Open a live viewer stream attached to `name` at `size`. */
  openViewer: (name: string, size: Size) => Promise<Viewer>
  /**
   * Optional hook invoked right before `api.newDetachedSession` when the backend supports
   * passing the requested initial size directly to creation (e.g. `createHostTmuxApi`'s
   * `initialSize` option). Avoids an idle placeholder + extra respawn.
   */
  prepareCreateSize?: (name: string, size: Size) => void
  /**
   * Optional session resize used when `prepareCreateSize` is absent (matching `tmuxBackend.ts`:
   * start an idle placeholder, resize the session to `size`, then respawn into `launch`).
   */
  resizeSession?: (name: string, size: Size) => Promise<void>
  /** Optional teardown hook called after `dispose()` closes viewers and kills sessions. */
  onDispose?: () => Promise<void> | void
}

/**
 * A `ContractBackend` built over any `TmuxApi` plus a viewer factory.
 * Drives the contract purely through the `TmuxApi` surface (`newDetachedSession`,
 * `releaseStartupOutput`, `respawnPane`, `killSession`, `paneIdentity`, `hasSession`,
 * `isPaneLive`, `listLiveSessions`, `pasteText`, `sendKey`, `capturePane`).
 */
export function createTmuxApiBackend(options: TmuxApiBackendOptions): ContractBackend {
  const { api } = options
  const created = new Set<string>()
  const viewers = new Set<Viewer>()

  return {
    async create(name, launch, size) {
      created.add(name)
      const command = tmuxApiLaunchCommand(launch)
      if (options.prepareCreateSize) {
        options.prepareCreateSize(name, size)
        try {
          await api.newDetachedSession(name, launch.cwd, command, true)
        } catch (error) {
          created.delete(name)
          throw error
        }
        return
      }
      const idleCmd = tmuxApiLaunchCommand({
        file: process.execPath,
        args: ['-e', IDLE_SCRIPT],
        cwd: homedir(),
        env: {}
      })
      await api.newDetachedSession(name, launch.cwd, idleCmd, true)
      try {
        if (options.resizeSession) await options.resizeSession(name, size)
        const pane = await api.paneIdentity(name)
        if (!pane) throw new Error(`Session ${name} vanished before its program started`)
        await api.respawnPane(pane.paneId, launch.cwd, command)
      } catch (error) {
        await api.killSession(name).catch(() => {})
        created.delete(name)
        throw error
      }
    },
    release: (name) => api.releaseStartupOutput(name),
    async respawn(name, launch) {
      const pane = await api.paneIdentity(name)
      if (!pane) throw new Error(`No session named ${name}`)
      await api.respawnPane(pane.paneId, launch.cwd, tmuxApiLaunchCommand(launch))
    },
    kill: (name) => api.killSession(name),
    async identity(name) {
      const pane = await api.paneIdentity(name)
      return pane ? { id: pane.paneId, pid: pane.pid } : null
    },
    has: (name) => api.hasSession(name),
    isLive: (name) => api.isPaneLive(name),
    async census() {
      const census = await api.listLiveSessions()
      if (!census.ok) throw new Error(census.error)
      return census.live
    },
    paste: (name, text) => api.pasteText(name, text),
    key: (name, keyName) => api.sendKey(name, keyName),
    capture: (name, historyLines) => api.capturePane(name, historyLines),
    async openViewer(name, size) {
      const raw = await options.openViewer(name, size)
      let closed = false
      const wrapped: Viewer = {
        onData: (listener) => raw.onData(listener),
        write: (data) => raw.write(data),
        resize: (next) => raw.resize(next),
        close() {
          if (closed) return
          closed = true
          viewers.delete(wrapped)
          raw.close()
        }
      }
      viewers.add(wrapped)
      return wrapped
    },
    async dispose() {
      for (const viewer of [...viewers]) viewer.close()
      viewers.clear()
      for (const name of [...created]) {
        if (await api.hasSession(name).catch(() => false)) {
          await api.killSession(name).catch(() => {})
        }
      }
      created.clear()
      await options.onDispose?.()
    }
  }
}
