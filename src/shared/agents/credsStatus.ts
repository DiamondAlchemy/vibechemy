// Pure mapping for Claude Code Keychain presence checks. The Settings Accounts editor must infer
// sign-in state from `security`'s exit code, never from the credential value itself.

export type ClaudeSignInState = 'signed-in' | 'signed-out' | 'unknown'

export interface KeychainLookupResult {
  exitCode: number | null
  error: boolean
}

export interface ClaudeCredsStatus {
  state: ClaudeSignInState
  /** e.g. 'max' | 'pro' — shown next to the check so the operator can tell the subs apart. */
  subscriptionType: string | null
}

export function claudeCredsStatus(result: KeychainLookupResult): ClaudeCredsStatus {
  if (result.exitCode === 44) return { state: 'signed-out', subscriptionType: null }
  if (result.error || result.exitCode !== 0) return { state: 'unknown', subscriptionType: null }
  return { state: 'signed-in', subscriptionType: null }
}

/** Extract display-only plan metadata from an opted-in credential read. */
export function claudeSubscriptionType(raw: string | null): string | null {
  if (!raw) return null
  try {
    const oauth = (JSON.parse(raw) as { claudeAiOauth?: { subscriptionType?: string } }).claudeAiOauth
    return typeof oauth?.subscriptionType === 'string' ? oauth.subscriptionType : null
  } catch {
    return null
  }
}
