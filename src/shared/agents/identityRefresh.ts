import { editConfigKey } from './configJson'

/** Remove only fetch metadata; no adjacent config bytes are serialized. */
export function removeIdentityFetchStamp(raw: string): string {
  return editConfigKey(raw, ['oauthAccount', 'profileFetchedAt'])
}

export interface ClaudeIdentity {
  email: string | null
  fetchedAt: number | null
}
export function parseClaudeIdentity(raw: string): ClaudeIdentity {
  try {
    const a = JSON.parse(raw)?.oauthAccount
    const stamp = typeof a?.profileFetchedAt === 'number' ? a.profileFetchedAt : Date.parse(a?.profileFetchedAt)
    return {
      email: typeof a?.emailAddress === 'string' ? a.emailAddress.trim() || null : null,
      fetchedAt: Number.isFinite(stamp) ? stamp : null
    }
  } catch {
    return { email: null, fetchedAt: null }
  }
}
