import type { SessionRecord } from '../types'
import { isClaudeFamilyPresetId, profileSlugFromPresetId } from './accountBadge'
export interface LoginIdentity {
  id: string
  label: string
  email: string | null
  livePaneCount: number
  refreshPending?: boolean
  unverified?: boolean
  ambiguous?: boolean
  correctionAt?: number
  correctionFrom?: string | null
}

/** Pre-private-config profile panes own only a secure-store selector. */
export function legacyClaudeProfileId(row: Pick<SessionRecord, 'accountProfileId' | 'presetId'>): string | null {
  return !row.accountProfileId && row.presetId.startsWith('profile-') ? profileSlugFromPresetId(row.presetId) : null
}

export function loginKey(row: Pick<SessionRecord, 'accountProfileId' | 'presetId'>): string {
  return (
    row.accountProfileId || (row.presetId.startsWith('profile-') ? profileSlugFromPresetId(row.presetId) : '@default')
  )
}

export function liveLoginCounts(rows: SessionRecord[]): Record<string, number> {
  const counts: Record<string, number> = Object.create(null)
  for (const r of rows) {
    if (
      !['running', 'detached'].includes(r.status) ||
      !(r.isClaude || r.claudeSessionId || r.accountProfileId || isClaudeFamilyPresetId(r.presetId))
    )
      continue
    const key = loginKey(r)
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

/** Poll baselines are separate from fresh UI reads, so a badge read cannot consume an alarm. */
export class LoginChanges {
  private known = new Map<string, string>()
  private corrected = new Map<string, number>()
  /** `platform` only words the notice: on Windows a running pane cannot switch account, so it points to a new pane. */
  constructor(private platform?: string) {}
  observe(rows: LoginIdentity[]): string[] {
    return this.events(rows).flatMap((e) => (e.notice ? [e.notice] : []))
  }
  events(rows: LoginIdentity[]): { summary: string; notice: string | null }[] {
    const ids = new Set(rows.map((r) => r.id))
    for (const id of this.known.keys()) {
      if (!ids.has(id)) {
        this.known.delete(id)
        this.corrected.delete(id)
      }
    }
    const notices: { summary: string; notice: string | null }[] = []
    for (const r of rows) {
      if (!r.email) continue // transient config replacement is not a logout
      const correction = r.correctionAt && r.correctionAt !== this.corrected.get(r.id)
      if (r.correctionAt) this.corrected.set(r.id, r.correctionAt)
      // A launch can capture correctionFrom AFTER /login but BEFORE this poll. Only the
      // poll's own baseline can tell whether an identity transition has been announced.
      const prior = this.known.get(r.id)
      this.known.set(r.id, r.email)
      if (prior && prior.toLowerCase() !== r.email.toLowerCase()) {
        const change = r.ambiguous
          ? `A login identity changed: ${prior} -> ${r.email}`
          : `${r.label} was re-logged: ${prior} -> ${r.email}`
        const summary = `${change}${correction ? ' (identity correction)' : ''}; ${r.livePaneCount} panes use this login.`
        const advice =
          this.platform === 'win32'
            ? "To use another account in a pane, start a new pane from that account's chip."
            : 'To change only one pane, use Switch account.'
        const notice = r.livePaneCount > 0 ? `${summary} ${advice}` : null
        notices.push({ summary, notice })
      }
    }
    return notices
  }
}

export function loginVerificationState(
  rows: SessionRecord[],
  profileId: string | null
): { after: number; unverified: boolean } {
  let after = 0
  let unverified = false
  for (const row of rows) {
    if (loginKey(row) !== (profileId ?? '@default')) continue
    const at = row.accountVerifiedAfter ?? 0
    if (at > after) {
      after = at
      unverified = !!row.accountIdentityUnverified
    } else if (at === after && row.accountIdentityUnverified) unverified = true
  }
  return { after, unverified }
}

export function loginVerificationAfter(rows: SessionRecord[], profileId: string | null): number {
  return loginVerificationState(rows, profileId).after
}
