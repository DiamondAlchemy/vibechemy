import { claudeIdentityLabel } from '../agents/profileIdentity'
import { isClaudeCli } from './cliKind'

/**
 * Billing-account badge: pure derivation for
 * "which account does this pane bill". Profile panes show their private config identity plus roster label;
 * default-credential panes show the current shared login (captured identity is a fallback).
 * Everything here is generic by construction — labels come from the profile roster and whatever
 * email claude.json holds; no account is ever hardcoded. IDENTITY ONLY: the parser extracts the
 * email address and nothing else — token material is never read, stored, or returned.
 */

/** How often main re-checks ~/.claude.json for a login-identity change (stat-gated, cheap). */
export const CLAUDE_LOGIN_POLL_MS = 15_000

/** Extract the login identity (oauthAccount.emailAddress) from a raw ~/.claude.json string.
 *  Malformed JSON / missing field → null. Never touches any other field. */
export function parseClaudeAccountEmail(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { oauthAccount?: { emailAddress?: unknown } }
    const email = parsed?.oauthAccount?.emailAddress
    return typeof email === 'string' && email.trim() ? email.trim() : null
  } catch {
    return null
  }
}

/**
 * Should a spawn capture the default-credential login for this preset? True only for claude-CLI
 * presets whose launch env does NOT redirect credentials — profile presets set
 * CLAUDE_CONFIG_DIR / CLAUDE_SECURESTORAGE_CONFIG_DIR to an isolated store, so ~/.claude.json is
 * not their billing identity and capturing it would stamp the WRONG account on the row.
 */
export function shouldCaptureAccount(command: string, env?: Record<string, string>): boolean {
  if (!isClaudeCli(command)) return false
  if (env && (env.CLAUDE_CONFIG_DIR || env.CLAUDE_SECURESTORAGE_CONFIG_DIR)) return false
  return true
}

/** Short badge text: the email localpart (or a profile label as-is), truncated to ~10 chars. */
export function accountShortLabel(identity: string, max = 10): string {
  const base = (identity.split('@')[0] || identity).trim()
  return base.length > max ? base.slice(0, max - 1) + '…' : base
}

// Seed/legacy rows can be recognized by id. Main also supplies isClaude for custom presets.
const CLAUDE_SEED_PRESET_IDS = new Set(['claude-opus', 'claude-fable', 'orchestrator', 'orchestrator-fable'])

/** Is this preset a Claude-family pane (claude/fable/opus seeds + profile-* accounts)? */
export function isClaudeFamilyPresetId(presetId: string): boolean {
  return CLAUDE_SEED_PRESET_IDS.has(presetId) || presetId.startsWith('profile-')
}

/** The profile slug inside a profile-* preset id: 'profile-p123-orch' → 'p123'. */
export function profileSlugFromPresetId(presetId: string): string {
  return presetId.replace(/^profile-/, '').replace(/-orch$/, '')
}

export interface AccountBadgeInput {
  isClaude?: boolean
  unverified?: boolean
  verifying?: boolean
  refreshPending?: boolean
  presetId: string
  /** Roster label when this is a profile-* pane (undefined when the roster row was deleted). */
  profileLabel?: string | null
  accountProfileId?: string | null
  /** Identity from the private config this pane actually launched with; unknown on old panes. */
  profileEmail?: string | null
  /** Login identity captured at spawn (default-credential panes; null on pre-badge rows). */
  accountEmail?: string | null
  /** The CURRENT default-credential login (null/undefined = unknown — never alarms on unknown). */
  currentEmail?: string | null
}

export interface AccountBadge {
  /** Short display text (localpart / truncated label). */
  label: string
  /** Full identity for the tooltip. */
  full: string
  kind: 'profile' | 'default'
  /** Default-credential pane whose login changed since spawn — the amber warning state. */
  stale: boolean
}

/**
 * The badge for one pane, or null when the pane shows none (non-Claude preset, or a
 * default-credential row with no known identity — show nothing rather than guess).
 * Profile panes are never stale: their creds are isolated, so the default login changing
 * cannot migrate their billing.
 */
export function paneAccountBadge(i: AccountBadgeInput): AccountBadge | null {
  if (!i.isClaude && !isClaudeFamilyPresetId(i.presetId)) return null
  if (i.accountProfileId || i.presetId.startsWith('profile-')) {
    const profile = (i.profileLabel ?? '').trim() || i.accountProfileId || profileSlugFromPresetId(i.presetId)
    const email = i.profileEmail?.trim() || null
    return {
      label: `${profile} · ${claudeIdentityLabel(email ? accountShortLabel(email) : null, i, 'unknown')}`,
      full: `${profile} · ${claudeIdentityLabel(email, i)}`,
      kind: 'profile',
      stale: false
    }
  }
  const captured = (i.accountEmail ?? '').trim()
  const email = (i.currentEmail ?? '').trim() || captured
  if (i.unverified || i.refreshPending || i.verifying)
    return {
      label: claudeIdentityLabel(email ? accountShortLabel(email) : null, i),
      full: `Default login · ${claudeIdentityLabel(email, i)}`,
      kind: 'default',
      stale: false
    }
  if (!email) return null
  return {
    label: accountShortLabel(email),
    full:
      captured && captured !== email
        ? `${email} · Login changed since this pane launched (${captured} → ${email}). The badge shows the current login.`
        : email,
    kind: 'default',
    stale: !!captured && captured !== email
  }
}
