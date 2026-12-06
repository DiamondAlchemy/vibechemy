/**
 * Drop-in `TmuxApi` implementation backed by the cross-platform session host.
 *
 * Handing `createHostTmuxApi(client, options)` to the unchanged `SessionManager`
 * lets Vibechemy run with no tmux installed (including on Windows).
 *
 * The adapter translates these backend differences for SessionManager:
 * - `b.deadLine`: `capturePane` appends tmux's `Pane is dead (status N, <ctime>)`
 *   line on the last row of a dead retained session, scrolling the visible screen by 1 row.
 * - `c.missingProgram`: `create`/`respawn` errors matching `Program not found: X`
 *   are rethrown as `command not found: X (status 127)` so `spawnFailure.ts` classifies them
 *   as `'cli-missing'`.
 * - `f.refusedMessage`, `f.refusedZero`: `sendKey` applies `tmux.ts:420`'s
 *   exact key-name guard before calling the host.
 *
 * Runtime imports (all cross-platform, zero POSIX-only calls):
 * - `node:path` (`resolve`)
 * - `@shared/launch/posix` (`posixShellQuote`, `renderPosixCommand`)
 * - `@shared/launch/parsePosix` (`parsePosixCommand`)
 * - `@shared/launch/hostLaunch` (`toHostLaunch`)
 * - `@shared/terminal/deliverText` (`deliverText`, `SUBMIT_DELAY_MS`)
 */
import { pathKey } from '../sessionhost/pathKey'
import { resolve } from 'node:path'
import { posixShellQuote, renderPosixCommand } from '@shared/launch/posix'
import { parsePosixCommand } from '@shared/launch/parsePosix'
import { toHostLaunch } from '@shared/launch/hostLaunch'
import { deliverText, SUBMIT_DELAY_MS } from '@shared/terminal/deliverText'
import type { HostLaunch, LaunchSpec } from '@shared/launch/types'
import type { TransportSendResult } from '@shared/terminal/sendDelivery'
import type { SessionDescription, SessionInfo, TerminalSize } from '@shared/sessionhost/protocol'
import type { SessionClient } from '../sessionhost/client'
import type { TmuxApi } from './SessionManager'
import type { InputPaneCensus, LiveCensus } from './backend'

export type HostApiClient = Pick<SessionClient, 'request'>

export interface HostTmuxApiOptions {
  /** Initial terminal dimensions for `newDetachedSession` (default 80x24). */
  defaultSize?: TerminalSize
  /** Optional per-session initial size lookup (used by the contract backend). */
  initialSize?: (name: string) => TerminalSize | undefined
  /** Initial label stored for `tmuxSocket()` / `setTmuxSocket()` (default `'vibechemy'`). */
  socket?: string
  /** Target platform passed to `toHostLaunch` (default `process.platform`). */
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  /** Injectable clock for `deliverText` and dead-pane timestamps (default `Date.now`). */
  now?: () => number
  /** Injectable sleep for `deliverText` (default unref'd `setTimeout`). */
  sleep?: (ms: number) => Promise<void>
  /** Optional hook receiving any pre-launch `notice` that the host launch schema cannot print inline. */
  onNotice?: (target: string, notice: string) => void
}

const PANE_ID_RE = /^%(\d+)$/
const BARE_KEY_RE = /^(?:[A-Za-z][A-Za-z0-9]*|[1-9])$/
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const

function isLiveInfo(info: SessionInfo): boolean {
  return !info.dead && !info.stopping
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** Format a local timestamp matching POSIX `ctime(3)` as tmux prints it in `Pane is dead (...)`. */
function formatCtime(ms: number): string {
  const d = new Date(ms)
  const day = String(d.getDate()).padStart(2, ' ')
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${day} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} ${d.getFullYear()}`
}

function formatDeadPaneLine(info: SessionInfo, atMs: number): string {
  const status =
    info.exitCode !== null ? `status ${info.exitCode}` : info.signal !== null ? `signal ${info.signal}` : 'status 0'
  return `Pane is dead (${status}, ${formatCtime(atMs)})`
}

/**
 * Translate the host's `Program not found: <X>` rejection into wording that
 * `src/shared/sessions/spawnFailure.ts:34` classifies as `'cli-missing'`.
 */
function rethrowHostLaunchError(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  const missing = /^Program not found:\s*(.+)$/.exec(message)
  if (missing) {
    throw new Error(`command not found: ${missing[1]} (status 127)`)
  }
  throw error
}

export function createHostTmuxApi(client: HostApiClient, options: HostTmuxApiOptions = {}): TmuxApi {
  let socketName = options.socket ?? 'vibechemy'
  const defaultSize = options.defaultSize ?? { cols: 80, rows: 24 }
  const platform = options.platform ?? process.platform
  const now = options.now ?? Date.now

  const deadTimestamps = new Map<string, number>()

  function parseCommandForHost(cwd: string, command: string): { spec: LaunchSpec; launch: HostLaunch } {
    // Reconstruct the exact `cd -- <resolvedCwd> && <command>` string `tmux.ts:27` builds,
    // then parse strictly with `parsePosixCommand` (no fallback on refusal).
    const fullCommand = `cd -- ${posixShellQuote(resolve(cwd))} && ${command}`
    const parsed = parsePosixCommand(fullCommand)
    if (!parsed.ok) {
      throw new Error(`Refused launch command: ${parsed.reason}`)
    }
    const converted = toHostLaunch(parsed.spec, { platform })
    const hardBlockers = converted.unsupported.filter(
      (issue) =>
        issue.field !== 'notice' &&
        !(issue.field === 'env' && issue.reason.includes('TERM=')) &&
        !(issue.field === 'unsetEnv' && issue.reason.includes('TERM='))
    )
    if (hardBlockers.length > 0) {
      throw new Error(`Unsupported host launch: ${hardBlockers.map((b) => b.reason).join('; ')}`)
    }
    const { launch } = converted
    if (!pathKey([...Object.keys(launch.env), ...launch.unsetEnv], platform)) {
      const env = options.env ?? process.env
      const key = pathKey(Object.keys(env), platform)
      if (key && env[key] !== undefined) launch.env[key] = env[key]
      else launch.unsetEnv.push('PATH')
    }
    return { spec: parsed.spec, launch }
  }

  async function findSession(target: string): Promise<SessionInfo | undefined> {
    const census = await client.request({ op: 'census' })
    const paneMatch = PANE_ID_RE.exec(target)
    if (paneMatch) {
      const serial = Number(paneMatch[1])
      return census.find((s) => s.serial === serial)
    }
    return census.find((s) => s.name === target)
  }

  async function resolveName(target: string): Promise<string> {
    if (!PANE_ID_RE.test(target)) return target
    const info = await findSession(target)
    if (!info) throw new Error(`Unknown session: ${target}`)
    return info.name
  }

  function tmuxSocket(): string {
    return socketName
  }

  function setTmuxSocket(name: string): void {
    socketName = name
  }

  async function hasTmux(): Promise<boolean> {
    try {
      await client.request({ op: 'census' })
      return true
    } catch {
      return false
    }
  }

  function configureServer(): Promise<void> {
    return Promise.resolve()
  }

  function cancelCopyMode(): Promise<void> {
    return Promise.resolve()
  }

  async function newDetachedSession(
    name: string,
    cwd: string,
    command: string,
    retainStartupOutput = false
  ): Promise<void> {
    const { spec, launch } = parseCommandForHost(cwd, command)
    const size = options.initialSize?.(name) ?? defaultSize
    try {
      await client.request({ op: 'create', name, cols: size.cols, rows: size.rows, launch })
    } catch (error) {
      rethrowHostLaunchError(error)
    }
    if (spec.notice !== undefined) options.onNotice?.(name, spec.notice)
    if (!retainStartupOutput) {
      await client.request({ op: 'release', name })
    }
  }

  async function releaseStartupOutput(target: string): Promise<void> {
    if (PANE_ID_RE.test(target)) {
      const info = await findSession(target)
      if (!info) return
      await client.request({ op: 'release', name: info.name })
      return
    }
    await client.request({ op: 'release', name: target })
  }

  async function paneIdentity(target: string): Promise<{ paneId: string; pid: number } | null> {
    const info = await findSession(target)
    if (!info) return null
    return { paneId: `%${info.serial}`, pid: info.pid ?? 0 }
  }

  async function paneStartCommand(paneId: string): Promise<string> {
    if (!PANE_ID_RE.test(paneId)) throw new Error('An exact tmux pane id is required')
    const info = await findSession(paneId)
    if (!info) throw new Error(`Unknown pane: ${paneId}`)
    const desc = await client.request({ op: 'describe', name: info.name })
    // Render the host's stored launch back into tmux's `#{pane_start_command}` form
    // (JSON-quoted when containing spaces, with trailing newline) so `recoverClaudeLaunchArgs`
    // decodes it identically to real tmux output — even across client reconnects.
    return `${JSON.stringify(renderPosixCommand(desc.launch))}\n`
  }

  async function respawnPane(paneId: string, cwd: string, command: string): Promise<void> {
    if (!PANE_ID_RE.test(paneId)) throw new Error('An exact tmux pane id is required')
    const info = await findSession(paneId)
    if (!info) throw new Error(`Unknown pane: ${paneId}`)
    const { spec, launch } = parseCommandForHost(cwd, command)
    try {
      await client.request({ op: 'respawn', name: info.name, launch })
    } catch (error) {
      rethrowHostLaunchError(error)
    }
    if (spec.notice !== undefined) options.onNotice?.(paneId, spec.notice)
  }

  async function hasSession(target: string): Promise<boolean> {
    return (await findSession(target)) !== undefined
  }

  async function isPaneLive(target: string): Promise<boolean> {
    const info = await findSession(target)
    return info !== undefined && isLiveInfo(info)
  }

  async function killSession(target: string): Promise<void> {
    if (PANE_ID_RE.test(target)) {
      const info = await findSession(target)
      if (!info) return
      await client.request({ op: 'kill', name: info.name })
      return
    }
    await client.request({ op: 'kill', name: target })
  }

  async function pasteText(target: string, text: string): Promise<void> {
    const name = await resolveName(target)
    await client.request({ op: 'paste', name, text })
  }

  async function sendKeysNoEnter(target: string, text: string): Promise<void> {
    if (text.length === 0) return
    await pasteText(target, text)
  }

  async function sendKey(target: string, key: string): Promise<void> {
    if (!BARE_KEY_RE.test(key)) throw new Error(`sendKey: not a bare key name: ${key}`)
    const name = await resolveName(target)
    await client.request({ op: 'key', name, key })
  }

  async function capturePane(target: string, lines = 200): Promise<string> {
    const name = await resolveName(target)
    const history = Math.max(0, Math.floor(lines))
    const raw = await client.request({ op: 'capture', name, history })
    // Check liveness via ordered `describe` AFTER `capture` so a process that printed its final
    // bytes and exited right before `capture` cannot be misread as still live from a stale census.
    let desc: SessionDescription
    try {
      desc = await client.request({ op: 'describe', name })
    } catch (error) {
      // Unretained session exited and was removed right after `capture` returned its live output.
      if (error instanceof Error && error.message === 'Unknown session') return raw
      throw error
    }
    if (!desc.dead) return raw
    // tmux prints `Pane is dead (status N, <ctime>)` on the last visible row,
    // pushing the visible screen up by 1 row into history. Re-capture at `history - 1`
    // so both the exact history count and any final bytes flushed before exit are included.
    const hostHistory = history > 0 ? history - 1 : 0
    const finalRaw = await client.request({ op: 'capture', name, history: hostHistory })
    const deathKey = `${desc.serial}:${desc.pid ?? ''}:${desc.exitCode ?? ''}:${desc.signal ?? ''}`
    let atMs = deadTimestamps.get(deathKey)
    if (atMs === undefined) {
      atMs = now()
      deadTimestamps.set(deathKey, atMs)
    }
    const deadLine = formatDeadPaneLine(desc, atMs)
    const rows = finalRaw.endsWith('\n') ? finalRaw.slice(0, -1).split('\n') : finalRaw.split('\n')
    if (history === 0 && rows.length > 0) rows.shift()
    rows.push(deadLine)
    return `${rows.join('\n')}\n`
  }

  async function sendKeys(target: string, text: string): Promise<TransportSendResult> {
    let resolved = target
    if (PANE_ID_RE.test(target)) {
      try {
        resolved = (await findSession(target))?.name ?? target
      } catch (error) {
        return { delivery: 'send-failed', error: error instanceof Error ? error.message : String(error) }
      }
    }
    return deliverText(text, {
      paste: (t) => pasteText(resolved, t),
      capture: (lines) => capturePane(resolved, lines),
      key: (k) => sendKey(resolved, k),
      isLive: () => isPaneLive(resolved),
      sleep: options.sleep,
      now
    })
  }

  async function listSessions(): Promise<string[]> {
    return (await client.request({ op: 'census' })).map((s) => s.name)
  }

  async function listLiveSessions(): Promise<LiveCensus> {
    try {
      const census = await client.request({ op: 'census' })
      return { ok: true, live: census.filter(isLiveInfo).map((s) => s.name) }
    } catch (error) {
      return { ok: false, error: `Could not read session host census: ${String(error)}` }
    }
  }

  async function listInputPanes(): Promise<InputPaneCensus> {
    try {
      const census = await client.request({ op: 'census' })
      const live: string[] = []
      const activePids = new Map<string, number>()
      for (const s of census) {
        if (!isLiveInfo(s)) continue
        live.push(s.name)
        if (s.pid !== null && s.pid > 0) activePids.set(s.name, s.pid)
      }
      return { ok: true, live, activePids }
    } catch (error) {
      return { ok: false, error: `Could not read session host input census: ${String(error)}` }
    }
  }

  return {
    SUBMIT_DELAY_MS,
    tmuxSocket,
    setTmuxSocket,
    hasTmux,
    configureServer,
    newDetachedSession,
    releaseStartupOutput,
    paneIdentity,
    paneStartCommand,
    respawnPane,
    hasSession,
    killSession,
    pasteText,
    sendKeys,
    isPaneLive,
    sendKeysNoEnter,
    sendKey,
    capturePane,
    cancelCopyMode,
    listSessions,
    listInputPanes,
    listLiveSessions
  }
}
