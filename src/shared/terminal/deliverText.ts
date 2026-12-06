/**
 * Backend-neutral prompt delivery sequence matching `sendKeys` in `src/main/sessions/tmux.ts:328-387`.
 *
 * Two copies of this sequence exist until `src/main/sessions/tmux.ts` is updated to call
 * `deliverText`; the differential test (`src/main/sessions/deliverText.differential.test.ts`)
 * drives both against identical real tmux panes to keep them from drifting.
 *
 * Pure and Node-free: reuses the composer detection and staging read-back helpers from
 * `src/shared/terminal/sendDelivery.ts` directly.
 */
import { composerExcerpt, hasComposerMarker, isTextStaged, type TransportSendResult } from './sendDelivery'

export const SUBMIT_DELAY_MS = 300

const SETTLE_POLL_MS = 250
const SETTLE_MAX_MS = 3000
const SUBMIT_POLL_MS = 250
const SUBMIT_RETRY_MS = 1200
const SUBMIT_MAX_MS = 2500
const CAPTURE_LINES = 40
const STABLE_DIFF_TOLERANCE = 3

export interface DeliverTextPrimitives {
  paste(text: string): Promise<void>
  capture(lines: number): Promise<string>
  key(name: string): Promise<void>
  isLive(): Promise<boolean>
  /** Optional scroll/copy-mode exit before paste or empty-text Enter (tmux only; omitted or no-op on the session host). */
  leaveScrollMode?: () => Promise<void>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms) as unknown as { unref?: () => void }
    if (typeof timer.unref === 'function') timer.unref()
  })

/** Mirrors `paneCharDiff` (`src/main/sessions/paneReady.ts:35-40`, which lives under `src/main/`). */
function charDiff(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  let d = Math.abs(a.length - b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) d++
  return d
}

async function settlePaste(
  capture: (lines: number) => Promise<string>,
  sleep: (ms: number) => Promise<void>,
  now: () => number
): Promise<string> {
  const start = now()
  let previous = await capture(CAPTURE_LINES)
  while (now() - start < SETTLE_MAX_MS) {
    await sleep(SETTLE_POLL_MS)
    const snapshot = await capture(CAPTURE_LINES)
    if (now() - start >= SUBMIT_DELAY_MS && charDiff(previous, snapshot) <= STABLE_DIFF_TOLERANCE) return snapshot
    previous = snapshot
  }
  return previous
}

/**
 * Paste `text`, wait for the screen to settle, verify staging (retrying paste once if a
 * composer is present and the text is absent), press Enter, and verify the composer cleared
 * (retrying Enter once after 1200 ms). Empty sends and panes without a composer retain the
 * transport-only contract (`enter-sent`).
 */
export async function deliverText(text: string, primitives: DeliverTextPrimitives): Promise<TransportSendResult> {
  const sleep = primitives.sleep ?? defaultSleep
  const now = primitives.now ?? Date.now

  if (text.length > 0) {
    try {
      await primitives.leaveScrollMode?.()
      await primitives.paste(text)
    } catch (error) {
      return { delivery: 'send-failed', error: error instanceof Error ? error.message : String(error) }
    }
  }

  try {
    let verifyComposer = false
    if (text.length > 0) {
      let snapshot = await settlePaste(primitives.capture, sleep, now)
      verifyComposer = hasComposerMarker(snapshot)
      if (verifyComposer && !isTextStaged(snapshot, text)) {
        // Allow a startup re-render to finish before the single retry. Recheck first so a slow
        // first paste is not duplicated merely because it appeared during this second wait.
        snapshot = await settlePaste(primitives.capture, sleep, now)
        verifyComposer = hasComposerMarker(snapshot)
        if (verifyComposer && !isTextStaged(snapshot, text)) {
          await primitives.leaveScrollMode?.()
          await primitives.paste(text)
          snapshot = await settlePaste(primitives.capture, sleep, now)
          verifyComposer = hasComposerMarker(snapshot)
        }
      }
      if (!(await primitives.isLive())) return { delivery: 'pane-gone' }
      if (verifyComposer && !isTextStaged(snapshot, text)) {
        return { delivery: 'not-staged', composer: composerExcerpt(snapshot) }
      }
    } else {
      await primitives.leaveScrollMode?.()
    }

    await primitives.key('Enter')
    if (!(await primitives.isLive())) return { delivery: 'pane-gone' }
    if (!verifyComposer) return { delivery: 'enter-sent' }

    const start = now()
    let retriedEnter = false
    let snapshot = ''
    while (now() - start < SUBMIT_MAX_MS) {
      await sleep(SUBMIT_POLL_MS)
      snapshot = await primitives.capture(CAPTURE_LINES)
      if (!isTextStaged(snapshot, text)) {
        if (!(await primitives.isLive())) return { delivery: 'pane-gone' }
        return { delivery: 'submitted' }
      }
      if (!retriedEnter && now() - start >= SUBMIT_RETRY_MS) {
        await primitives.key('Enter')
        retriedEnter = true
      }
    }
    if (!(await primitives.isLive())) return { delivery: 'pane-gone' }
    return { delivery: 'staged', composer: composerExcerpt(snapshot) }
  } catch (error) {
    try {
      if (!(await primitives.isLive())) return { delivery: 'pane-gone' }
    } catch (probeError) {
      return { delivery: 'send-failed', error: `Could not verify pane liveness: ${String(probeError)}` }
    }
    return { delivery: 'send-failed', error: error instanceof Error ? error.message : String(error) }
  }
}
