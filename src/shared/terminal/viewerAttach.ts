import type { AttachReply } from '../ipc'
import type { SpawnFailureKind } from '../sessions/spawnFailure'
import type { TerminalGridSize } from './settledResize'

/** What a terminal pane renders after an attach attempt: live, or an in-pane error with Retry. */
export type ViewerAttachOutcome = { ok: true } | { ok: false; kind: SpawnFailureKind; message: string }

/**
 * Await one viewer attach and normalize every way it can fail (a failure reply, a rejected IPC)
 * into a message the pane shows in place of a blank terminal.
 */
export async function attachViewerSafely(attach: () => Promise<AttachReply | void>): Promise<ViewerAttachOutcome> {
  try {
    const reply = await attach()
    if (!reply || reply.ok) return { ok: true }
    const detail = reply.reason && reply.reason !== reply.message ? ` (${reply.reason})` : ''
    return { ok: false, kind: reply.kind, message: `${reply.message}${detail}` }
  } catch (error) {
    return {
      ok: false,
      kind: 'unknown',
      message: `attach failed: ${error instanceof Error ? error.message : String(error)}`
    }
  }
}

export interface FreshViewerResizeDeps {
  /** Detach the current viewer; resolves once main acknowledges its physical exit. */
  detach: () => Promise<void>
  isDisposed: () => boolean
  /** Clear xterm and size its empty grid to the target (the new viewer repaints into it). */
  prepare: (size: TerminalGridSize) => void
  attach: (size: TerminalGridSize) => Promise<AttachReply | void>
  /** Record the geometry as current — ONLY after the replacement viewer is live. */
  commit: (size: TerminalGridSize) => void
  /** The replacement viewer failed: the pane must show this instead of an empty grid. */
  fail: (outcome: Extract<ViewerAttachOutcome, { ok: false }>) => void
}

/**
 * The settled-resize fresh-viewer transaction: detach → clear/size → attach one new viewer.
 * The old viewer is already gone when the new one is spawned, so a spawn failure here used to
 * leave a silently blank pane; it now always reaches `fail`.
 */
export async function runFreshViewerResize(size: TerminalGridSize, deps: FreshViewerResizeDeps): Promise<void> {
  await deps.detach()
  if (deps.isDisposed()) return
  deps.prepare(size)
  const outcome = await attachViewerSafely(() => deps.attach(size))
  if (deps.isDisposed()) return
  if (outcome.ok) deps.commit(size)
  else deps.fail(outcome)
}
