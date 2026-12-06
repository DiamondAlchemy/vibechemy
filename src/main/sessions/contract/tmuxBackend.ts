import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import * as pty from 'node-pty'
import { VIEWER_UTF8_FLAG, viewerAttachArgs } from '@shared/sessions/viewerAttach'
import { shellQuote } from '../../presets/PresetRegistry'
import * as tmux from '../tmux'
import type { ContractBackend, Launch, Size, Viewer } from './types'

const pexec = promisify(execFile)
const IDLE = { file: process.execPath, args: ['-e', 'setInterval(() => {}, 1 << 30)'], cwd: homedir(), env: {} }

/** The POSIX command string the app sends for a launch (PresetRegistry.buildLaunchCommand's shape). */
export function launchCommandLine(launch: Launch): string {
  const keys = Object.keys(launch.env)
  const parts = keys.length > 0 ? ['env', ...keys.map((k) => `${k}=${shellQuote(launch.env[k])}`)] : []
  return [...parts, shellQuote(launch.file), ...launch.args.map(shellQuote)].join(' ')
}

/**
 * The contract backend over today's `tmux.ts`, on whatever socket `setTmuxSocket` selected.
 * Two things tmux.ts has no export for and the adapter does itself: the initial window size
 * (`resize-window`, the same window-local pin a viewer attach later releases) and the viewer
 * (node-pty running the attach command exactly as PtyBridge builds it).
 */
export function createTmuxBackend(): ContractBackend {
  const created = new Set<string>()
  const viewers = new Set<pty.IPty>()

  return {
    async create(name, launch, size) {
      created.add(name)
      // SessionManager.spawn always launches with retained startup output. The program must
      // start at its size (a resize after its first output reflows that output), so an idle
      // placeholder holds the pane while the window is sized, then the program replaces it.
      await tmux.newDetachedSession(name, launch.cwd, launchCommandLine(IDLE), true)
      await pexec(
        'tmux',
        ['-L', tmux.tmuxSocket(), 'resize-window', '-t', name, '-x', String(size.cols), '-y', String(size.rows)],
        { cwd: homedir() }
      )
      const pane = await tmux.paneIdentity(name)
      if (!pane) throw new Error(`Session ${name} vanished before its program started`)
      await tmux.respawnPane(pane.paneId, launch.cwd, launchCommandLine(launch))
    },
    release: (name) => tmux.releaseStartupOutput(name),
    async respawn(name, launch) {
      const pane = await tmux.paneIdentity(name)
      if (!pane) throw new Error(`No session named ${name}`)
      await tmux.respawnPane(pane.paneId, launch.cwd, launchCommandLine(launch))
    },
    async kill(name) {
      await tmux.killSession(name)
      created.delete(name)
    },
    async identity(name) {
      const pane = await tmux.paneIdentity(name)
      return pane ? { id: pane.paneId, pid: pane.pid } : null
    },
    has: (name) => tmux.hasSession(name),
    isLive: (name) => tmux.isPaneLive(name),
    async census() {
      const census = await tmux.listLiveSessions()
      if (!census.ok) throw new Error(census.error)
      return census.live
    },
    paste: (name, text) => tmux.pasteText(name, text),
    key: (name, keyName) => tmux.sendKey(name, keyName),
    capture: (name, historyLines) => tmux.capturePane(name, historyLines),
    async openViewer(name: string, size: Size): Promise<Viewer> {
      const client = pty.spawn('tmux', [VIEWER_UTF8_FLAG, '-L', tmux.tmuxSocket(), ...viewerAttachArgs(name)], {
        name: 'xterm-256color',
        cols: size.cols,
        rows: size.rows,
        cwd: homedir(),
        env: process.env as Record<string, string>
      })
      viewers.add(client)
      const seen: string[] = []
      const listeners: ((data: string) => void)[] = []
      client.onData((data) => {
        seen.push(data)
        for (const listener of listeners) listener(data)
      })
      let closed = false
      const close = (): void => {
        if (closed) return
        closed = true
        viewers.delete(client)
        client.kill()
      }
      client.onExit(() => {
        closed = true
        viewers.delete(client)
      })
      // The contract's viewer is attached when openViewer resolves; a tmux client draws only once attached.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          close()
          reject(new Error(`The viewer of ${name} drew nothing within 5000 ms`))
        }, 5000)
        const settle = (): void => {
          clearTimeout(timer)
          drawn.dispose()
          exited.dispose()
        }
        const drawn = client.onData(() => {
          settle()
          resolve()
        })
        const exited = client.onExit(({ exitCode }) => {
          settle()
          reject(new Error(`The viewer of ${name} exited (${exitCode}) before attaching`))
        })
      })
      return {
        onData(listener) {
          for (const data of seen) listener(data)
          listeners.push(listener)
        },
        write: (data) => client.write(data),
        resize: ({ cols, rows }) => client.resize(cols, rows),
        close
      }
    },
    async dispose() {
      for (const client of [...viewers]) client.kill()
      viewers.clear()
      // One listing, then kills only: the kill of the last session takes the tmux server down, and a
      // query sent while it goes can fail ("server exited unexpectedly"). Nothing is asked after a kill.
      const left = [...created]
      created.clear()
      if (left.length === 0) return
      const live = new Set(await tmux.listSessions())
      for (const name of left) if (live.has(name)) await tmux.killSession(name)
    }
  }
}
