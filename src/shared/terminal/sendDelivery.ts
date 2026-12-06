export type TransportDelivery =
  | 'submitted'
  | 'staged'
  | 'not-staged'
  | 'blocked-dialog'
  | 'enter-sent'
  | 'pane-gone'
  | 'send-failed'

export type TransportSendResult =
  | { delivery: 'submitted' | 'enter-sent' }
  | { delivery: 'staged' | 'not-staged'; composer: string }
  | { delivery: 'blocked-dialog'; waitingFor?: string }
  | { delivery: 'pane-gone' }
  | { delivery: 'send-failed'; error: string }

export type SendResult =
  | { ok: true; delivery: 'submitted' | 'enter-sent' }
  | { ok: false; delivery: 'staged' | 'not-staged'; composer: string; message: string }
  | { ok: false; delivery: 'blocked-dialog'; waitingFor?: string; message: string }
  | { ok: false; delivery: 'pane-gone' | 'send-failed'; message: string }
  | { ok: false; delivery?: never; message: string }

export function classifyTransportDelivery(probe: { enterSent: boolean; paneLive: boolean }): TransportDelivery {
  if (!probe.paneLive) return 'pane-gone'
  return probe.enterSent ? 'enter-sent' : 'send-failed'
}

const normalise = (text: string): string => text.replace(/\s+/g, ' ').trim()
const composerMarker = /^\s*(?:[❯›]|│\s*>)(?:\s|$)/u
const border = /^\s*[─━-]{3,}/u

/** Without a recognised composer, read-back cannot distinguish shell echo from staged input. */
export function hasComposerMarker(snapshot: string): boolean {
  return snapshot.split(/\r?\n/).some((line) => composerMarker.test(line))
}

/** Only the active input is evidence: submitted prompts remain in the transcript above it.
 * Claude also leaves "paste again to expand" below an EMPTY composer after submitting. */
export function isTextStaged(snapshot: string, text: string): boolean {
  if (!text.length) return false
  const lines = snapshot.trimEnd().split(/\r?\n/).slice(-40)
  const markerAt = lines.findLastIndex((line) => composerMarker.test(line))
  let region: string
  if (markerAt >= 0) {
    const input = lines.slice(markerAt)
    const end = input.findIndex((line, i) => i > 0 && border.test(line))
    region = input
      .slice(0, end < 0 ? undefined : end)
      .join('\n')
      .replace(composerMarker, '')
    if (!normalise(region) || /^Press up to edit queued messages\s*$/i.test(normalise(region))) return false
  } else {
    // Other CLIs and shells do not share a composer glyph. Keep the fallback bounded.
    region = lines.slice(-6).join('\n')
  }
  if (/\[Pasted text #\d+(?:\s+\+\d+ lines)?\]/i.test(region)) return true
  if (/paste again to expand/i.test(region)) return true
  const prefix = normalise(text.split(/\r?\n/).find((line) => line.trim()) ?? '').slice(0, 24)
  const content = normalise(region)
  if (prefix.length > 0 && (prefix.length < 6 ? content.startsWith(prefix) : content.includes(prefix))) return true
  // A narrow composer wraps the task and can scroll its beginning out of view. Check the visible
  // tail as well so a successful paste is still recognised.
  const tail = normalise(text).slice(-24)
  return tail.length >= 12 && content.includes(tail)
}

export function composerExcerpt(snapshot: string): string {
  return snapshot
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .slice(-6)
    .join('\n')
    .slice(-400)
}
