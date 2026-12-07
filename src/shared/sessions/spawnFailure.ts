/**
 * Classify a pane spawn / viewer attach failure from its raw error text, and say what it means
 * in words an orchestrator can act on. Pure and Node-free (shared by main and renderer).
 *
 * Why this exists: tmux reports a full Mac-wide pty table as
 * "create window failed: fork failed: Device not configured" (ENXIO), and orchestrators kept
 * reading that as memory pressure. A real fork resource failure prints EAGAIN "Resource
 * temporarily unavailable" instead, so the two must never share a message.
 */

import { isClaudeProfileFailure } from '../agents/claudeProfileFailure'
import { FILE_ENV_READ_PREFIX } from '../launch/envFromFile'
import { findLauncherRefusal } from '../launch/windowsLauncher'

export type SpawnFailureKind =
  | 'env-from-file'
  | 'profile-config'
  | 'launcher-refused'
  | 'pty-exhausted'
  | 'resources'
  | 'disk'
  | 'cli-missing'
  | 'unknown'

/** Machine headroom at the moment of a spawn/attach. Any field may be null when its probe failed. */
export interface Headroom {
  ptySlotsUsed: number | null
  ptySlotsMax: number | null
  /** kern.memorystatus_level: 100 = normal, lower = more memory pressure. */
  memoryPressure: number | null
}

export interface SpawnFailure {
  kind: SpawnFailureKind
  message: string
}

function fileEnvRefusal(text: string): string | undefined {
  // String(error) retains the type for host capability and pre-launch validation failures too.
  if (text.startsWith('FileEnvError: ')) return text.slice('FileEnvError: '.length)
  const message = text.replace(/^Error: /, '')
  if (message.startsWith(FILE_ENV_READ_PREFIX)) return message
  const startup = 'Process exited during startup: '
  if (!message.startsWith(startup)) return undefined
  // A notice or a shell read error can precede the refusal. Keep wrapped path lines and drop
  // tmux's dead-pane footer. An exec error quoting the wrapper's printf is a different failure.
  const lines = message
    .slice(startup.length)
    .split(/\n+Pane is dead \(/, 1)[0]
    .trimEnd()
    .split('\n')
  const line = lines.findIndex((s) => s.startsWith(FILE_ENV_READ_PREFIX))
  return line < 0 ? undefined : lines.slice(line).join('\n')
}

export function classifySpawnFailure(errorText: string): SpawnFailureKind {
  if (fileEnvRefusal(errorText)) return 'env-from-file'
  if (isClaudeProfileFailure(errorText)) return 'profile-config'
  // The Windows session host refused to start a .cmd or .bat launcher, and its sentence says why.
  if (findLauncherRefusal(errorText)) return 'launcher-refused'
  const t = errorText.toLowerCase()
  if (/\benxio\b|device not configured/.test(t)) return 'pty-exhausted'
  if (/\benospc\b|no space left on device/.test(t)) return 'disk'
  if (/\beagain\b|\benomem\b|resource temporarily unavailable|cannot allocate memory/.test(t)) return 'resources'
  if (/command not found|exit(?:ed)?(?: with)?(?: code)? 127\b|\bstatus 127\b/.test(t)) return 'cli-missing'
  return 'unknown'
}

function slots(h: Headroom | null | undefined): string {
  if (!h || h.ptySlotsUsed == null) return 'pty slot usage unknown'
  return `${h.ptySlotsUsed} of ${h.ptySlotsMax ?? '?'} pseudo-terminals in use on this Mac`
}

/**
 * Vibechemy is named as THE holder only when its own held count is known and is most of the
 * table in use; otherwise it is the usual suspect, not a proven one.
 */
function ptyHolder(headroom: Headroom | null | undefined, mcHeld: number | null | undefined): string {
  const used = headroom?.ptySlotsUsed
  if (mcHeld != null && used != null && used > 0 && mcHeld * 2 >= used)
    return `Vibechemy holds ${mcHeld} of them and must be restarted to free them`
  return 'restart Vibechemy (usually the holder) or whatever process is holding them'
}

/** A human, actionable sentence for one failure kind (headroom numbers woven in when known). */
export function describeSpawnFailure(
  kind: SpawnFailureKind,
  headroom?: Headroom | null,
  opts: { mcHeld?: number | null } = {}
): string {
  switch (kind) {
    case 'env-from-file':
      return 'the pane could not load its file-backed environment'
    case 'profile-config':
      return 'Claude profile configuration could not be prepared; follow its repair instructions and retry'
    case 'launcher-refused':
      return 'the session host refused to start a .cmd or .bat launcher; its own sentence says what to change'
    case 'pty-exhausted':
      return `pty table exhausted: ${slots(headroom)}; ${ptyHolder(headroom, opts.mcHeld)} (this is NOT a memory problem)`
    case 'resources':
      return `out of process or memory resources (EAGAIN/ENOMEM)${
        headroom?.memoryPressure != null ? `; memory level ${headroom.memoryPressure} (100 = normal)` : ''
      }; close idle panes or apps and retry`
    case 'disk':
      return 'disk full (ENOSPC): free disk space and retry'
    case 'cli-missing':
      return 'the agent CLI was not found (exit 127 / command not found): install it or fix PATH in Settings → Agents'
    case 'unknown':
      return `spawn failed for an unrecognised reason (${slots(headroom)})`
  }
}

/**
 * True for a kind whose message is the failure's own words, kept on every surface as they are and
 * never replaced by a generic sentence: a Claude profile's repair text, a launcher or file refusal.
 */
export function keepsOwnWords(kind: SpawnFailureKind): boolean {
  return kind === 'profile-config' || kind === 'launcher-refused' || kind === 'env-from-file'
}

/** The message for one failure: its own words for keepsOwnWords kinds, else the generic sentence. */
function messageFor(kind: SpawnFailureKind, errorText: string, headroom: Headroom | null | undefined): string {
  if (kind === 'env-from-file') return fileEnvRefusal(errorText) ?? errorText
  if (kind === 'profile-config') return errorText
  if (kind === 'launcher-refused') return findLauncherRefusal(errorText) ?? errorText
  return describeSpawnFailure(kind, headroom)
}

/** Classify + describe in one step; the raw text is kept by the caller, never replaced. */
export function explainSpawnFailure(errorText: string, headroom?: Headroom | null): SpawnFailure {
  const kind = classifySpawnFailure(errorText)
  return { kind, message: messageFor(kind, errorText, headroom) }
}

/** Compact one-line headroom summary for error messages and logs. */
export function formatHeadroom(h: Headroom | null | undefined): string {
  if (!h) return 'headroom unknown'
  const mem = h.memoryPressure == null ? '?' : String(h.memoryPressure)
  return `pty ${h.ptySlotsUsed ?? '?'}/${h.ptySlotsMax ?? '?'}, memory level ${mem}/100`
}

/** Slots left in the pty table at which an otherwise-unexplained failure is read as exhaustion. */
export const PTY_EXHAUSTION_MARGIN = 8

/**
 * node-pty's attach failure ("posix_spawnp failed.") carries no errno, so the text alone reads as
 * 'unknown'. When the pty table is at (or within PTY_EXHAUSTION_MARGIN of) its limit, that failure
 * is exhaustion — say so. Any kind the text already identified is kept.
 */
export function refineWithHeadroom(kind: SpawnFailureKind, headroom: Headroom | null | undefined): SpawnFailureKind {
  if (kind !== 'unknown' || !headroom) return kind
  const { ptySlotsUsed: used, ptySlotsMax: max } = headroom
  if (used != null && max != null && used >= max - PTY_EXHAUSTION_MARGIN) return 'pty-exhausted'
  return kind
}

/** Full attach/spawn diagnosis: text classification refined by headroom, plus a readable message. */
export function diagnoseFailure(
  errorText: string,
  headroom: Headroom | null | undefined
): SpawnFailure & { raw: string; headroom: Headroom | null } {
  const kind = refineWithHeadroom(classifySpawnFailure(errorText), headroom)
  return {
    kind,
    message: messageFor(kind, errorText, headroom),
    raw: errorText,
    headroom: headroom ?? null
  }
}
