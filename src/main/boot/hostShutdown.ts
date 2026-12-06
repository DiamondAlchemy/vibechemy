/**
 * Host-backend-only "File > Quit and Close All Panes..." flow.
 *
 * Uses only the existing authenticated `census` and `shutdown` requests over
 * the connected session-host client plus the launcher's existing process-identity
 * seam (injected via `HostControl.inspectProcess`). Purely type-dependent on
 * Electron (no host-only module imports, so packaged macOS on tmux never loads
 * session-host code).
 */
import type { MessageBoxOptions } from 'electron'

export const DEFAULT_CENSUS_TIMEOUT_MS = 5_000
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000
export const DEFAULT_CLOSE_GRACE_MS = 250
const PID_POLL_MS = 50

export type HostProcessState = 'gone' | 'not-ours' | 'ours' | 'unknown'

export interface HostControl {
  /** Host process ID from the authenticated handshake. */
  readonly pid: number
  /** Resolves once the host client socket closes. */
  readonly closed: Promise<void>
  /** True once `closed` has settled. */
  isClosed: () => boolean
  /** Live (non-dead, non-stopping) pane count from a fresh host census. */
  livePaneCount: (timeoutMs?: number) => Promise<number>
  /** Sends the existing authenticated `shutdown` request to the host. */
  shutdown: (timeoutMs?: number) => Promise<void>
  /** Verifies host process identity via the launcher's existing identity seam. */
  inspectProcess: () => Promise<HostProcessState>
}

export type ConfirmDialog = MessageBoxOptions & { detail: string; buttons: string[] }
export type InfoDialog = MessageBoxOptions & { detail: string; buttons: string[] }

/**
 * Confirmation dialog wording. States only what happens right now (census count,
 * closing panes, stopping the background session host, and quitting) — promises
 * nothing about any future start.
 */
export function confirmQuitAndCloseAllPanesDialog(livePanes: number): ConfirmDialog {
  if (livePanes <= 0) {
    return {
      type: 'question',
      title: 'Quit and Close All Panes',
      message: 'Quit Vibechemy and stop its session host?',
      detail: 'No panes are running. Vibechemy will stop its background session host and quit.',
      buttons: ['Quit and Stop Host', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    }
  }
  const countLine =
    livePanes === 1 ? '1 pane is running and will be closed.' : `${livePanes} panes are running and will be closed.`
  return {
    type: 'warning',
    title: 'Quit and Close All Panes',
    message: 'Quit Vibechemy and close all panes?',
    detail: `${countLine} Vibechemy will stop its background session host and quit.`,
    buttons: ['Quit and Close All Panes', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  }
}

export function hostAlreadyStoppedDialog(pid: number, state: 'gone' | 'not-ours'): InfoDialog {
  const detail =
    state === 'gone'
      ? `Session host process ${pid} is no longer running. Vibechemy will now quit.`
      : `Process ${pid} now belongs to another program, so the session host is no longer running. Vibechemy will now quit.`
  return {
    type: 'info',
    title: 'Session host already stopped',
    message: 'The background session host is already stopped.',
    detail,
    buttons: ['OK'],
    defaultId: 0,
    noLink: true
  }
}

export interface ShutdownErrorDialog {
  title: string
  body: string
}

export function shutdownFailureDialog(observation: string, title = 'Could not stop session host'): ShutdownErrorDialog {
  return {
    title,
    body: `Vibechemy did not quit.\n\n${observation}\n\nAny running panes may still be open.`
  }
}

export type QuitAndCloseResult =
  | { outcome: 'quit'; livePanes: number; alreadyStopped?: 'gone' | 'not-ours' }
  | { outcome: 'cancelled'; livePanes: number }
  | { outcome: 'failed'; reason: string }

export interface QuitAndCloseOptions {
  control: HostControl | undefined
  /** Shows the confirmation dialog and resolves to the pressed button index. */
  confirm: (box: ConfirmDialog) => Promise<number>
  /** Shows an informational dialog (e.g. when a disconnected host is verified gone). */
  inform: (box: InfoDialog) => Promise<void>
  /** Shows a failure dialog when census, shutdown, or identity verification fails. */
  showError: (title: string, body: string) => void
  /** Quits the Electron app after the host is confirmed gone. */
  quit: () => void
  censusTimeoutMs?: number
  shutdownTimeoutMs?: number
  /** Brief grace wait for `control.closed` when a census fails on a dying pipe before reporting query failure. */
  closeGraceMs?: number
  isPidAlive?: (pid: number) => boolean
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    if (typeof t.unref === 'function') t.unref()
  })

async function waitWithDeadline(promise: Promise<unknown>, deadline: number, now: () => number): Promise<boolean> {
  const remaining = deadline - now()
  if (remaining <= 0) return false
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), remaining)
        if (typeof timer.unref === 'function') timer.unref()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function waitForPidExit(
  pid: number,
  deadline: number,
  isPidAlive: (pid: number) => boolean,
  now: () => number,
  sleep: (ms: number) => Promise<void>
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  while (isPidAlive(pid)) {
    const left = deadline - now()
    if (left <= 0) return false
    await sleep(Math.min(PID_POLL_MS, left))
  }
  return true
}

async function safeInspectProcess(control: HostControl): Promise<HostProcessState> {
  try {
    return await control.inspectProcess()
  } catch {
    return 'unknown'
  }
}

/**
 * Runs the confirmed shutdown sequence:
 * 1. If the host connection is already closed, skips census and checks process identity via the
 *    launcher's identity seam: gone or not-ours informs the user and quits; ours or unknown stays open.
 * 2. Otherwise queries fresh host census, asks for confirmation naming that count, re-checks census
 *    after confirm (re-prompting if panes grew while the dialog was open), sends the existing
 *    authenticated `shutdown` request, and waits boundedly for socket close and host exit (verifying
 *    process identity if the PID is still alive so Windows PID reuse does not cause a false failure).
 * 3. Calls `quit()` only once the host is confirmed gone; every error is worded from what was observed.
 */
export async function quitAndCloseAllPanes(options: QuitAndCloseOptions): Promise<QuitAndCloseResult> {
  const { control, confirm, inform, showError, quit } = options
  const censusTimeoutMs = options.censusTimeoutMs ?? DEFAULT_CENSUS_TIMEOUT_MS
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
  const closeGraceMs = options.closeGraceMs ?? DEFAULT_CLOSE_GRACE_MS
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const now = options.now ?? (() => performance.now())
  const sleep = options.sleep ?? defaultSleep

  const fail = (observation: string, title?: string): QuitAndCloseResult => {
    const err = shutdownFailureDialog(observation, title)
    showError(err.title, err.body)
    return { outcome: 'failed', reason: observation }
  }

  const resolveClosedConnection = async (): Promise<QuitAndCloseResult> => {
    const state = await safeInspectProcess(control!)
    if (state === 'gone' || state === 'not-ours') {
      await inform(hostAlreadyStoppedDialog(control!.pid, state))
      quit()
      return { outcome: 'quit', livePanes: 0, alreadyStopped: state }
    }
    if (state === 'ours') {
      return fail(
        `The connection to the session host is already closed, and session host process ${control!.pid} is still running.`
      )
    }
    return fail(
      `The connection to the session host is already closed, and process ${control!.pid} is still alive, but its identity could not be verified.`,
      'Could not verify session host'
    )
  }

  const queryCensus = async (): Promise<{ ok: true; count: number } | { ok: false; result: QuitAndCloseResult }> => {
    if (control!.isClosed()) {
      return { ok: false, result: await resolveClosedConnection() }
    }
    try {
      return { ok: true, count: await control!.livePaneCount(censusTimeoutMs) }
    } catch (error) {
      // On Windows a dying named pipe often surfaces ECONNRESET/EPIPE before the close event;
      // wait briefly for `control.closed` so a single click still decides by process identity.
      if (control!.isClosed() || (await waitWithDeadline(control!.closed, now() + closeGraceMs, now))) {
        return { ok: false, result: await resolveClosedConnection() }
      }
      const detail = error instanceof Error ? error.message : String(error)
      return { ok: false, result: fail(`Could not query running panes from the session host (${detail}).`) }
    }
  }

  if (!control) {
    return fail('The session host connection is not ready.')
  }

  const initialCensus = await queryCensus()
  if (!initialCensus.ok) {
    return initialCensus.result
  }
  let livePanes = initialCensus.count

  // Re-check census after confirmation so panes created while the modal dialog was open
  // (e.g. via the live control plane on :4880) are never closed uncounted.
  for (;;) {
    const response = await confirm(confirmQuitAndCloseAllPanesDialog(livePanes))
    if (response !== 0) {
      return { outcome: 'cancelled', livePanes }
    }

    const freshCensus = await queryCensus()
    if (!freshCensus.ok) {
      return freshCensus.result
    }
    if (freshCensus.count > livePanes) {
      livePanes = freshCensus.count
      continue
    }
    livePanes = freshCensus.count
    break
  }

  const deadline = now() + shutdownTimeoutMs
  const sec = Math.round(shutdownTimeoutMs / 1000)
  let disconnectedDuringShutdown = false
  try {
    const budget = Math.max(1, Math.ceil(deadline - now()))
    const shutdownPromise = control.shutdown(budget)
    let shutdownTimer: NodeJS.Timeout | undefined
    try {
      const completed = await Promise.race([
        shutdownPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          shutdownTimer = setTimeout(() => resolve(false), budget)
          if (typeof shutdownTimer.unref === 'function') shutdownTimer.unref()
        })
      ])
      if (!completed) {
        void shutdownPromise.catch(() => {})
        return fail(`Timed out after ${sec} s waiting for the session host to reply to the shutdown request.`)
      }
    } finally {
      if (shutdownTimer !== undefined) clearTimeout(shutdownTimer)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // A clean shutdown can close the socket before the final reply drains; keep checking
    // socket close + process identity on disconnect, and report any explicit host error directly.
    if (message !== 'Session host disconnected') {
      return fail(`The session host reported an error during shutdown: ${message}.`, 'Session host shutdown error')
    }
    disconnectedDuringShutdown = true
  }

  const socketClosed = await waitWithDeadline(control.closed, deadline, now)
  if (!socketClosed) {
    return fail(
      disconnectedDuringShutdown
        ? `The session host disconnected, and timed out after ${sec} s waiting for the connection to close.`
        : `Timed out after ${sec} s waiting for the session host connection to close.`
    )
  }

  const pidGone = await waitForPidExit(control.pid, deadline, isPidAlive, now, sleep)
  if (!pidGone) {
    const state = await safeInspectProcess(control)
    if (state !== 'gone' && state !== 'not-ours') {
      if (state === 'ours') {
        return fail(
          `The connection to the session host closed, but session host process ${control.pid} is still running after ${sec} s.`
        )
      }
      return fail(
        `The connection to the session host closed, and process ${control.pid} is still alive after ${sec} s, but its identity could not be verified.`,
        'Could not verify session host'
      )
    }
  }

  quit()
  return { outcome: 'quit', livePanes }
}
