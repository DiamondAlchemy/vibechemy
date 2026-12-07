import { execFile, type ExecFileOptions } from 'node:child_process'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  composerExcerpt,
  hasComposerMarker,
  isTextStaged,
  type TransportSendResult
} from '@shared/terminal/sendDelivery'
import { paneCharDiff, STABLE_DIFF_TOLERANCE } from './paneReady'
import { shellQuote } from '../presets/PresetRegistry'
import { resolveClipboardCommand } from './tmuxClipboard'

const exec = promisify(execFile)
// A newly started server inherits its client's cwd. Never anchor it in a disposable worktree.
function pexec(
  file: string,
  args: string[],
  options: Pick<ExecFileOptions, 'timeout' | 'maxBuffer'> = {}
): Promise<{ stdout: string; stderr: string }> {
  return exec(file, args, { ...options, cwd: homedir() })
}

// tmux 3.7b can ignore -c after the server's cwd is deleted. All pane launches must cd themselves.
function launchCommand(cwd: string, command: string): string {
  return `cd -- ${shellQuote(resolve(cwd))} && ${command}`
}

/**
 * Vibechemy runs its own tmux server on a dedicated socket so our mouse,
 * copy-mode and clipboard config never touches the user's personal tmux (the
 * default socket). Every tmux invocation in the app — including PtyBridge's
 * `attach-session` — MUST go through this socket, or it'll talk to the wrong
 * server and our sessions/bindings won't be found. The dev identity points this
 * at 'vibechemy-dev' at boot so development and packaged sessions stay isolated.
 */
let SOCKET = 'vibechemy'

export function tmuxSocket(): string {
  return SOCKET
}

/** Called once at boot by index.ts with the resolved identity's socket. */
export function setTmuxSocket(name: string): void {
  SOCKET = name
}

/** Prefix every tmux call with `-L <socket>` (our private server). */
function t(...args: string[]): string[] {
  return ['-L', SOCKET, ...args]
}

/** Only explicit tmux absence diagnostics are negative evidence; fork/permission/protocol errors are not. */
function absent(error: unknown, target = false): boolean {
  const e = error as { code?: unknown; stderr?: unknown }
  if (e?.code !== 1 || typeof e.stderr !== 'string') return false
  const message = e.stderr.trim()
  return (
    /^no server running on [^\n]+$/.test(message) ||
    /^error connecting to [^\n]+ \(No such file or directory\)$/.test(message) ||
    (target && /^can't find (session|pane|window): [^\n]+$/.test(message))
  )
}

/**
 * The two answers (exit 1) a query can get while the server ends after its last session, and neither
 * is evidence of absence. Still up with no session left: "no current target". tmux fails to find a
 * current session before it looks at the named target, so with any session on the server a missing
 * named target is "can't find session/pane/window" instead. Gone before it answered: "server exited
 * unexpectedly".
 */
const ENDING_ANSWERS = new Set(['no current target', 'server exited unexpectedly'])

function serverEnding(error: unknown): boolean {
  const e = error as { code?: unknown; stderr?: unknown }
  return e?.code === 1 && typeof e.stderr === 'string' && ENDING_ANSWERS.has(e.stderr.trim())
}

const ENDING_RETRIES = 2
const ENDING_PAUSE_MS = 100

/**
 * One READ-only tmux query. A query that reached a server as it ends is asked again after a short
 * pause, at most twice; the answer is then the explicit absence, the live truth, or the same error,
 * thrown. Never for a write: a retried write could act twice.
 */
async function readQuery(
  args: string[],
  options: Pick<ExecFileOptions, 'timeout' | 'maxBuffer'> = {}
): Promise<{ stdout: string; stderr: string }> {
  for (let retry = 0; ; retry++) {
    try {
      return await pexec('tmux', args, options)
    } catch (error) {
      if (retry === ENDING_RETRIES || !serverEnding(error)) throw error
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ENDING_PAUSE_MS)
        if (typeof timer.unref === 'function') timer.unref()
      })
    }
  }
}

export type LiveCensus = { ok: true; live: string[] } | { ok: false; error: string }

export async function hasTmux(): Promise<boolean> {
  try {
    // Intentionally no -L: just checks the binary exists, not our server.
    await pexec('tmux', ['-V'])
    return true
  } catch {
    return false
  }
}

/**
 * Drop every window-local `window-size` so the server-global value (smallest) sizes each window
 * from its attached clients again. One tmux client for all windows (`;`-chained). Best effort: a
 * failure here must never fail a spawn — it is logged and the next sweep or viewer attach retries.
 */
async function releasePinnedWindowSizes(): Promise<void> {
  try {
    const { stdout } = await pexec('tmux', t('list-windows', '-a', '-F', '#{window_id}'), { timeout: 5000 })
    const ids = stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((id) => /^@\d+$/.test(id))
    if (ids.length === 0) return
    const args = ids.flatMap((id, i) => [...(i ? [';'] : []), 'set-option', '-w', '-u', '-t', id, 'window-size'])
    await pexec('tmux', t(...args), { timeout: 5000 })
  } catch (error) {
    console.warn('[tmux] window-size release sweep failed', error)
  }
}

/**
 * Configure OUR tmux server for the way Vibechemy drives panes.
 * Server-global, idempotent, and re-applied on every spawn on purpose: a tmux
 * server exits once its last session dies, so a fresh server (default config)
 * can appear at any time — re-asserting here keeps the config from silently
 * reverting.
 */
export async function configureServer(): Promise<void> {
  // Forward wheel events so alternate-screen applications can scroll their own transcript. tmux
  // history alone cannot show those applications’ output. TerminalPane intercepts unmodified left
  // clicks during capture so one click still focuses the pane for typing.
  await pexec('tmux', t('set-option', '-g', 'mouse', 'on'))
  // Vibechemy renders its own pane chrome and the tmux status line leaks the hostname.
  await pexec('tmux', t('set-option', '-g', 'status', 'off'))
  await pexec('tmux', t('set-option', '-g', 'set-clipboard', 'on'))
  // Real scrollback for shells/primary-screen panes (agent TUIs keep their transcript internally).
  await pexec('tmux', t('set-option', '-g', 'history-limit', '50000'))
  // Multiple viewers can attach to one session. Under the default latest-client policy, activating
  // a wide viewer clips the right side in a narrow pane. Size to the smallest client so wider
  // viewers show filler while every viewer can read the full line.
  await pexec('tmux', t('set-option', '-g', 'window-size', 'smallest'))
  // A window-local manual width set by tmux resize-window overrides the global policy. Clear those
  // overrides even on windows that currently have only an external client. New viewers also clear
  // the override when attaching.
  await releasePinnedWindowSizes()
  // Wheel routing: an app that requested mouse (Claude/OpenCode/Codex TUIs) gets the wheel events
  // and scrolls ITS OWN transcript — exactly like iTerm2; anything else on the primary screen
  // (plain shell, pagers) enters copy-mode (-e = auto-exit at the bottom) and scrolls real tmux
  // history. Alt-screen without mouse has nothing to scroll (no history) — the wheel is a no-op
  // there and the pane History button remains the fallback.
  const wheelCond = '#{mouse_any_flag}'
  await pexec(
    'tmux',
    t(
      'bind-key',
      '-n',
      'WheelUpPane',
      'if-shell',
      '-Ft=',
      wheelCond,
      'send-keys -Mt=',
      'if-shell -Ft= "#{alternate_on}" "" "copy-mode -et="'
    )
  )
  await pexec('tmux', t('bind-key', '-n', 'WheelDownPane', 'if-shell', '-Ft=', wheelCond, 'send-keys -Mt=', ''))
  // Drag selection copies to the system clipboard and keeps its highlight. A plain click exits copy
  // mode so the next keystroke reaches the live prompt. A drag re-enters selection through
  // MouseDrag1Pane and copies on release.
  const clipboard = await resolveClipboardCommand()
  for (const table of ['copy-mode', 'copy-mode-vi']) {
    if (clipboard) {
      await pexec('tmux', t('bind-key', '-T', table, 'MouseDragEnd1Pane', 'send-keys', '-X', 'copy-pipe', clipboard))
    } else {
      // Clear the default or a previous tool's binding. Shift-drag selects in xterm for copying.
      // Right-click Copy sees only xterm's selection, so it cannot copy the highlighted tmux drag.
      await pexec('tmux', t('unbind-key', '-T', table, 'MouseDragEnd1Pane'))
    }
    await pexec('tmux', t('bind-key', '-T', table, 'MouseDown1Pane', 'send-keys', '-X', 'cancel'))
  }
}

/** Creates a detached session; `command` is run by tmux via `sh -c`. */
export async function newDetachedSession(
  name: string,
  cwd: string,
  command: string,
  retainStartupOutput = false
): Promise<void> {
  // A blocked bootstrap keeps the pane alive while configuration runs. The worker does not
  // start until retention is set, so even its very first output survives an immediate exit.
  const args = t(
    'new-session',
    '-d',
    '-s',
    name,
    '-c',
    cwd,
    launchCommand(cwd, retainStartupOutput ? 'exec /bin/sleep 2147483647' : command)
  )
  for (let retry = 0; ; retry++) {
    try {
      await pexec('tmux', args)
      break
    } catch (error) {
      // On 3.6b and 3.8 a create can reach the old server as its last session exits. Only this
      // ending diagnostic was observed for a create. Confirm the exact name before replaying the write.
      if (retry === ENDING_RETRIES || !serverEnding(error)) throw error
      if ((error as { stderr: string }).stderr.trim() !== 'server exited unexpectedly') throw error
      if (await hasSession(`=${name}`)) break
    }
  }
  await configureServer()
  if (retainStartupOutput)
    await pexec(
      'tmux',
      t(
        'set-option',
        '-w',
        '-t',
        name,
        'remain-on-exit',
        'on',
        ';',
        'respawn-pane',
        '-k',
        '-t',
        name,
        '-c',
        cwd,
        launchCommand(cwd, command)
      )
    )
}

/** Return a successfully observed worker to the server's normal exit policy. */
export async function releaseStartupOutput(name: string): Promise<void> {
  await pexec('tmux', t('set-option', '-wu', '-t', name, 'remain-on-exit'))
}

/** Bind a relaunch to the exact existing pane, never the session's mutable active-pane selection. */
export async function paneIdentity(name: string): Promise<{ paneId: string; pid: number | null } | null> {
  try {
    // 3.6b retains the PID of a dead pane. 3.8 keeps its ID but leaves the PID field empty.
    const { stdout } = await readQuery(t('display-message', '-p', '-t', name, '#{pane_dead} #{pane_pid} #{pane_id}'), {
      timeout: 5000
    })
    const value = stdout.trim()
    if (!value && !(await hasSession(name))) return null
    const match = value.match(/^([01]) ([1-9]\d*)? (%\d+)$/)
    if (!match || (match[1] === '0' && !match[2])) throw new Error('Invalid tmux pane identity response')
    return { paneId: match[3], pid: match[2] ? Number(match[2]) : null }
  } catch (error) {
    if (absent(error, true)) return null
    throw error
  }
}

/** Original launch metadata for pre-migration panes. Do not log it: custom environments may
 * contain private values. The caller extracts only literal Claude role arguments. */
export async function paneStartCommand(paneId: string): Promise<string> {
  if (!/^%\d+$/.test(paneId)) throw new Error('An exact tmux pane id is required')
  const { stdout } = await pexec('tmux', t('display-message', '-p', '-t', paneId, '#{pane_start_command}'), {
    maxBuffer: 256 * 1024
  })
  return stdout
}

/** Keep the pane, window, session and attached viewers. Retention makes early failure observable. */
export async function respawnPane(paneId: string, cwd: string, command: string): Promise<void> {
  if (!/^%\d+$/.test(paneId)) throw new Error('An exact tmux pane id is required')
  await pexec(
    'tmux',
    t(
      'set-option',
      '-w',
      '-t',
      paneId,
      'remain-on-exit',
      'on',
      ';',
      'respawn-pane',
      '-k',
      '-t',
      paneId,
      '-c',
      cwd,
      launchCommand(cwd, command)
    )
  )
}

export async function hasSession(name: string): Promise<boolean> {
  try {
    await readQuery(t('has-session', '-t', name), { timeout: 5000 })
    return true
  } catch (error) {
    if (absent(error, true)) return false
    throw error
  }
}

export async function killSession(name: string): Promise<void> {
  await pexec('tmux', t('kill-session', '-t', name))
}

/** Frame text as one terminal paste; tmux adds brackets only when the application requests them. */
export async function pasteText(name: string, text: string): Promise<void> {
  await cancelCopyMode(name)
  const buffer = `mc-${randomUUID()}`
  try {
    // Async execFile has no `input` option: write to the child's stdin, never argv or a temp file.
    await new Promise<void>((resolve, reject) => {
      const child = execFile(
        'tmux',
        t('load-buffer', '-b', buffer, '-'),
        { cwd: homedir(), timeout: 10000 },
        (error) => {
          if (error) reject(error)
          else resolve()
        }
      )
      child.stdin!.on('error', reject)
      child.stdin!.end(text)
    })
    await pexec('tmux', t('paste-buffer', '-p', '-d', '-b', buffer, '-t', name), { timeout: 10000 })
  } catch (error) {
    await pexec('tmux', t('delete-buffer', '-b', buffer), { timeout: 10000 }).catch(() => {})
    throw error
  }
}

export const SUBMIT_DELAY_MS = 300
const sendDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    if (typeof timer.unref === 'function') timer.unref()
  })

/** Capture errors must reach sendKeys: silence is not proof of submission. */
async function settlePaste(name: string): Promise<string> {
  const start = Date.now()
  let previous = await capturePane(name, 40)
  while (Date.now() - start < 3000) {
    await sendDelay(250)
    const snapshot = await capturePane(name, 40)
    if (Date.now() - start >= SUBMIT_DELAY_MS && paneCharDiff(previous, snapshot) <= STABLE_DIFF_TOLERANCE)
      return snapshot
    previous = snapshot
  }
  return previous
}

/** Paste, verify staging, then verify that Enter clears the active composer (submitted or queued).
 * Empty sends and panes without a composer retain the transport-only contract. */
export async function sendKeys(name: string, text: string): Promise<TransportSendResult> {
  if (text.length > 0) {
    try {
      await pasteText(name, text)
    } catch (error) {
      return { delivery: 'send-failed', error: error instanceof Error ? error.message : String(error) }
    }
  }
  try {
    let verifyComposer = false
    if (text.length > 0) {
      let snapshot = await settlePaste(name)
      verifyComposer = hasComposerMarker(snapshot)
      if (verifyComposer && !isTextStaged(snapshot, text)) {
        // Allow a startup re-render to finish before the single retry. Recheck first so a slow
        // first paste is not duplicated merely because it appeared during this second wait.
        snapshot = await settlePaste(name)
        verifyComposer = hasComposerMarker(snapshot)
        if (verifyComposer && !isTextStaged(snapshot, text)) {
          await pasteText(name, text)
          snapshot = await settlePaste(name)
          verifyComposer = hasComposerMarker(snapshot)
        }
      }
      if (!(await isPaneLive(name))) return { delivery: 'pane-gone' }
      if (verifyComposer && !isTextStaged(snapshot, text))
        return { delivery: 'not-staged', composer: composerExcerpt(snapshot) }
    } else {
      await cancelCopyMode(name)
    }
    await pexec('tmux', t('send-keys', '-t', name, 'Enter'), { timeout: 10000 })
    if (!(await isPaneLive(name))) return { delivery: 'pane-gone' }
    if (!verifyComposer) return { delivery: 'enter-sent' }

    const start = Date.now()
    let retriedEnter = false
    let snapshot = ''
    while (Date.now() - start < 2500) {
      await sendDelay(250)
      snapshot = await capturePane(name, 40)
      if (!isTextStaged(snapshot, text)) {
        if (!(await isPaneLive(name))) return { delivery: 'pane-gone' }
        return { delivery: 'submitted' }
      }
      if (!retriedEnter && Date.now() - start >= 1200) {
        await pexec('tmux', t('send-keys', '-t', name, 'Enter'), { timeout: 10000 })
        retriedEnter = true
      }
    }
    if (!(await isPaneLive(name))) return { delivery: 'pane-gone' }
    return { delivery: 'staged', composer: composerExcerpt(snapshot) }
  } catch (error) {
    try {
      if (!(await isPaneLive(name))) return { delivery: 'pane-gone' }
    } catch (probeError) {
      return { delivery: 'send-failed', error: `Could not verify pane liveness: ${String(probeError)}` }
    }
    return { delivery: 'send-failed', error: error instanceof Error ? error.message : String(error) }
  }
}

export async function isPaneLive(name: string): Promise<boolean> {
  try {
    const { stdout } = await readQuery(t('display-message', '-p', '-t', name, '#{pane_dead}'), { timeout: 5000 })
    const value = stdout.trim()
    // tmux 3.6 returns exit 0 and an empty display for gone targets. A second,
    // explicit has-session absence is required; empty/failed reads alone prove nothing.
    if (!value && !(await hasSession(name))) return false
    if (value !== '0' && value !== '1') throw new Error('Invalid tmux pane liveness response')
    return value === '0'
  } catch (error) {
    if (absent(error, true)) return false
    throw error
  }
}

/**
 * Type literal text WITHOUT submitting — the insert-only half of cross-workspace
 *  dispatch: the operator proofreads and presses Enter themselves.
 */
export async function sendKeysNoEnter(name: string, text: string): Promise<void> {
  if (text.length === 0) return
  await pasteText(name, text)
}

/**
 * Send ONE named tmux key ("Down", "Enter", "Escape") — a keypress, not text. Deliberately NOT
 * `-l`: the point is that tmux resolves the NAME to a key code, which is what a TUI selection list
 * responds to. Used to answer a CLI first-run trust dialog before typing a task into it, since
 * that dialog defaults to "No, exit" and the task's own Enter would quit the agent.
 * Rejects anything that is not a bare key name, so operator text can never reach this path and be
 * reinterpreted as keystrokes.
 */
export async function sendKey(name: string, key: string): Promise<void> {
  if (!/^(?:[A-Za-z][A-Za-z0-9]*|[1-9])$/.test(key)) throw new Error(`sendKey: not a bare key name: ${key}`)
  await pexec('tmux', t('send-keys', '-t', name, key), { timeout: 10000 })
}

/** Capture a session pane's recent visible output (incl. `lines` of scrollback) — used
 *  by the control plane so the orchestrator can read a worker's own narrative. */
export async function capturePane(name: string, lines = 200): Promise<string> {
  const { stdout } = await pexec('tmux', t('capture-pane', '-t', name, '-p', '-S', `-${lines}`), { timeout: 10000 })
  return stdout
}

/**
 * Cancel copy mode before typing or pasting into a primary-screen pane. Wheel scrolling can put a
 * shell or Codex into copy mode, and TerminalPane consumes the focusing click. Clear the mode on
 * that click so input reaches the application. Ignore the harmless error when the pane is already
 * live.
 */
export async function cancelCopyMode(name: string): Promise<void> {
  await pexec('tmux', t('send-keys', '-t', name, '-X', 'cancel'), { timeout: 10000 }).catch((error) => {
    if (error.killed || error.code !== 1) throw error
  })
}

export async function listSessions(): Promise<string[]> {
  try {
    const { stdout } = await readQuery(t('list-sessions', '-F', '#{session_name}'))
    return stdout
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
  } catch (error) {
    if (absent(error)) return []
    throw error
  }
}

export type InputPaneCensus =
  | { ok: true; live: string[]; activePids: Map<string, number> }
  | { ok: false; error: string }

function paneCensusRows(stdout: string): string[] {
  const rows = stdout.split('\n').filter(Boolean)
  // With zero sessions, list-panes exits 1 ("no current target") on 3.6b and 3.8.
  // An empty success cannot confirm a roster and must reach the caller as a failed read.
  if (rows.length === 0) throw new Error('Empty tmux list-panes response')
  return rows
}

/** One census supplies both roster liveness and the active pane process for registry discovery. */
export async function listInputPanes(): Promise<InputPaneCensus> {
  try {
    const { stdout } = await readQuery(
      t('list-panes', '-a', '-F', '#{pane_dead} #{pane_pid} #{window_active} #{pane_active} #{session_name}'),
      { timeout: 10000 }
    )
    const live = new Set<string>()
    const activePids = new Map<string, number>()
    for (const line of paneCensusRows(stdout)) {
      // A retained pane has a numeric PID in 3.6b and an empty PID in 3.8. Live rows require a PID.
      const match = line.match(/^([01]) ([1-9]\d*)? ([01]) ([01]) (.+)$/)
      if (!match || (match[1] === '0' && !match[2])) throw new Error('Invalid tmux input census response')
      if (match[1] === '1') continue
      live.add(match[5])
      if (match[3] === '1' && match[4] === '1') activePids.set(match[5], Number(match[2]))
    }
    return { ok: true, live: [...live], activePids }
  } catch (error) {
    if (absent(error)) return { ok: true, live: [], activePids: new Map() }
    return { ok: false, error: `Could not read tmux input census: ${String(error)}` }
  }
}

/** One probe for live processes across our socket, including sessions with retained dead panes. */
export async function listLiveSessions(): Promise<LiveCensus> {
  try {
    // Non-UTF-8 tmux clients sanitize tabs to underscores. Use a printable status prefix so
    // a GUI/minimal environment cannot make live panes disappear from the durable roster.
    const { stdout } = await readQuery(t('list-panes', '-a', '-F', '#{pane_dead} #{session_name}'))
    const lines = paneCensusRows(stdout)
    if (lines.some((line) => !/^[01] .+$/.test(line))) throw new Error('Invalid tmux census response')
    return { ok: true, live: [...new Set(lines.filter((line) => line.startsWith('0 ')).map((line) => line.slice(2)))] }
  } catch (error) {
    if (absent(error)) return { ok: true, live: [] }
    return { ok: false, error: `Could not read tmux census: ${String(error)}` }
  }
}
