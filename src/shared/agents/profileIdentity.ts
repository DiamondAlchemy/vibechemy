import type { ClaudeCredsStatus } from './credsStatus'

export interface ProfileIdentity {
  id: string
  label: string
  email: string | null
  refreshPending?: boolean
  unverified?: boolean
}
export interface ProfileAccountStatus extends ClaudeCredsStatus {
  id: string
  email: string | null
  sameAccountAs: string[]
  livePaneCount: number
  unverified?: boolean
  verifying?: boolean
  refreshPending?: boolean
}

/** Unknown identities are never evidence of a match; labels are display-only. */
export function sameAccountLabels(id: string, rows: ProfileIdentity[]): string[] {
  const normalize = (email: string | null): string => (email ?? '').trim().toLowerCase()
  const verified = rows.filter((r) => !r.refreshPending && !r.unverified)
  const email = normalize(verified.find((r) => r.id === id)?.email ?? null)
  return email ? verified.filter((r) => r.id !== id && normalize(r.email) === email).map((r) => r.label) : []
}

/** A refresh changes confidence, never hides the last known identity. */
export function claudeIdentityLabel(
  email: string | null | undefined,
  state: { refreshPending?: boolean; verifying?: boolean; unverified?: boolean } = {},
  unknown = 'identity unknown'
): string {
  const marker = state.unverified ? 'unverified' : state.refreshPending || state.verifying ? 'refresh pending' : null
  return `${email || unknown}${marker ? ` · ${marker}` : ''}`
}
