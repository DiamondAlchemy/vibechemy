import { readFileSync, statSync } from 'node:fs'
import { parseClaudeIdentity, type ClaudeIdentity } from '@shared/agents/identityRefresh'
import { refreshClaudeIdentity } from '../presets/claudeProfileConfig'

export interface VerifiedClaudeIdentity extends ClaudeIdentity {
  verifying: boolean
  refreshPending: boolean
  unverified: boolean
  correctionAt?: number
  correctionFrom?: string | null
}
/** One identity-only seam for launch invalidation, badges, Settings and the notice poll. */
export class ClaudeIdentityService {
  private cache = new Map<string, { stamp: string; identity: ClaudeIdentity }>()
  private lastEmail = new Map<string, string>()
  private pending = new Map<string, { at: number; from: string | null; unverified: boolean }>()
  constructor(
    private fileFor: (profileId: string | null) => string,
    private now: () => number = Date.now
  ) {}
  private read(profileId: string | null): ClaudeIdentity {
    try {
      const file = this.fileFor(profileId)
      const st = statSync(file)
      const stamp = `${st.mtimeMs}:${st.size}`
      const prior = this.cache.get(file)
      if (prior?.stamp === stamp) return prior.identity
      const identity = parseClaudeIdentity(readFileSync(file, 'utf8'))
      if (identity.email) this.lastEmail.set(profileId ?? '@default', identity.email)
      this.cache.set(file, { stamp, identity })
      return identity
    } catch {
      return { email: null, fetchedAt: null }
    }
  }
  async refresh(profileId: string | null): Promise<number> {
    const before = this.read(profileId)
    try {
      const at = await refreshClaudeIdentity(this.fileFor(profileId), { lockTimeoutMs: 100 })
      this.pending.set(profileId ?? '@default', {
        at,
        from: before.email ?? this.lastEmail.get(profileId ?? '@default') ?? null,
        unverified: false
      })
      return at
    } catch (error) {
      this.pending.set(profileId ?? '@default', {
        at: this.now(),
        from: before.email ?? this.lastEmail.get(profileId ?? '@default') ?? null,
        unverified: true
      })
      throw error // Launch callers use SessionManager's best-effort wrapper.
    }
  }
  current(profileId: string | null, launchedAfter = 0, launchUnverified = false): VerifiedClaudeIdentity {
    const identity = this.read(profileId)
    const request = this.pending.get(profileId ?? '@default')
    const after = Math.max(launchedAfter, request?.at ?? 0)
    const pending = after > 0 && (!identity.fetchedAt || identity.fetchedAt <= after)
    const failed =
      request && request.at > launchedAfter
        ? request.unverified
        : launchUnverified || (!!request && request.at === launchedAfter && request.unverified)
    const email = identity.email ?? request?.from ?? this.lastEmail.get(profileId ?? '@default') ?? null
    const unverified = (pending && (failed || this.now() - after >= 30_000)) || (!identity.email && !!email)
    const refreshPending = pending && !unverified
    // Settings refreshes affect the next launch. Older siblings keep their normal polling rate.
    const verifying = refreshPending && launchedAfter > 0 && launchedAfter >= (request?.at ?? 0)
    return {
      ...identity,
      email,
      refreshPending,
      verifying,
      unverified,
      ...(request && !request.unverified && !pending && !unverified
        ? { correctionAt: request.at, correctionFrom: request.from }
        : {})
    }
  }
}
