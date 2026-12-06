/**
 * User-editable AGENT ACCOUNT profiles: the `agent.profiles` setting drives the
 * `profile-*` preset family — one named chip per additional account of an agent (e.g. two Claude
 * subs). Mirrors the OpenCode model roster, with two deliberate differences: (1) NO defaults — an
 * empty roster means NO chips (the operator's main login is untouched until they add a profile);
 * (2) the `id` is STABLE and assigned at creation, never derived from `label`, because the label is
 * renamable and the id names the isolated credential dir (`~/.vibechemy/profiles/<id>/`).
 */
export const PROFILES_KEY = 'agent.profiles'

export type ProfileRole = 'orchestrator' | 'both'

export interface AgentProfile {
  id: string // stable slug (assigned at creation, NOT derived from the renamable label)
  agentId: string // base agent: 'claude' (v1). Later: 'grok' | 'opencode' | 'codex'
  label: string // operator's custom name — "Claude Work 1", "Work Claude", "Team Claude"
  role: ProfileRole // orchestrator = summon chip only; both = + a worker spawn chip
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/

export function isProfileId(id: unknown): id is string {
  return typeof id === 'string' && ID_RE.test(id)
}

/** Windows maps these names to devices in every folder, so none of them can be an account folder there. Lexical only:
 * a caller checks it before any file call is made under the name. */
export function isWindowsDeviceName(id: string): boolean {
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(id)
}

/** Parse the persisted roster. Empty/malformed → [] (no chips until the operator adds one). Each row
 *  needs a valid stable id + a non-empty label; agentId defaults 'claude', role defaults 'orchestrator'. */
export function parseAgentProfiles(raw: string | null | undefined): AgentProfile[] {
  if (!raw || !raw.trim()) return []
  try {
    const arr = JSON.parse(raw) as unknown
    if (!Array.isArray(arr)) return []
    const out: AgentProfile[] = []
    const seen = new Set<string>()
    for (const e of arr) {
      const r = e as Partial<AgentProfile>
      const id = isProfileId(r.id) ? r.id : ''
      const label = typeof r.label === 'string' ? r.label.trim() : ''
      if (!id || !label || seen.has(id)) continue
      seen.add(id)
      const agentId = typeof r.agentId === 'string' && r.agentId.trim() ? r.agentId.trim() : 'claude'
      const role: ProfileRole = r.role === 'both' ? 'both' : 'orchestrator'
      // Ignore legacy account-level model choices when reading profiles. Both leads and workers use
      // their role’s configured model.
      out.push({ id, agentId, label, role })
    }
    return out
  } catch {
    return []
  }
}

/** The generated preset ids for a profile — an orchestrator lead and (for role 'both') a worker. */
export function profilePresetIds(p: Pick<AgentProfile, 'id'>): { orch: string; worker: string } {
  return { orch: `profile-${p.id}-orch`, worker: `profile-${p.id}` }
}

/** A fresh stable id for a NEW profile (UI helper only — never derive from the renamable label). */
export function newProfileId(): string {
  return 'p' + Math.random().toString(36).slice(2, 8)
}

/** The account list as written: a JSON array of objects, each with a string id; null when it is not one. */
function accountListIds(raw: string | null | undefined): Set<string> | null {
  let value: unknown
  try {
    value = JSON.parse(raw ?? '')
  } catch {
    return null
  }
  if (
    !Array.isArray(value) ||
    !value.every((row) => row !== null && typeof row === 'object' && !Array.isArray(row) && typeof row.id === 'string')
  )
    return null
  return new Set(value.map((row) => (row as { id: string }).id))
}

/**
 * Whether a value is a well-formed account list: a JSON array of objects, each with a string id. The settings writer
 * refuses any other value for the account list.
 */
export function isAccountListValue(raw: string | null | undefined): boolean {
  return accountListIds(raw) !== null
}

/** The Claude account ids in a list as written, once each: every row with a valid profile id whose agentId is absent,
 * blank or 'claude' (the parser's default), whatever its label. Anything that is not such a row is skipped. */
function writtenClaudeIds(raw: string | null | undefined): string[] {
  let value: unknown
  try {
    value = JSON.parse(raw ?? '')
  } catch {
    return []
  }
  if (!Array.isArray(value)) return []
  const ids = new Set<string>()
  for (const row of value) {
    if (row === null || typeof row !== 'object') continue
    const { id, agentId } = row as { id?: unknown; agentId?: unknown }
    if (!isProfileId(id)) continue
    if ((typeof agentId === 'string' && agentId.trim() ? agentId.trim() : 'claude') === 'claude') ids.add(id)
  }
  return [...ids]
}

/**
 * Claude-profile ids present in the PREVIOUS roster but gone from the NEXT — the set whose
 * credentials must be PURGED (removing a profile orphaned its scoped
 * Keychain OAuth token + creds dir forever; re-adding the same id silently reused the old login).
 * Both values are read as written, never through the parser, which drops a blank-named row:
 * - the next: an account counts as removed only when NO row with its id is in it, whatever that row's label, so a
 *   blank name never purges an account; a next value that is not a well-formed list removes nothing;
 * - the previous: every Claude row with a valid id counts, whatever its label, so a row saved with a blank name and
 *   then dropped is still purged (and on Windows still checked for running panes).
 */
export function removedProfileIds(prevRaw: string | null | undefined, nextRaw: string | null | undefined): string[] {
  const kept = accountListIds(nextRaw)
  if (!kept) return []
  return writtenClaudeIds(prevRaw).filter((id) => !kept.has(id))
}
