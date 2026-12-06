import type { SessionRecord } from '../types'
import { legacyClaudeProfileId, loginKey } from './sharedLogins'
export interface ClaudeAccountTarget {
  id: string | null
  label: string
  isolate?: boolean
}
export function claudeAccountTargets(
  row: Pick<SessionRecord, 'accountProfileId' | 'presetId'>,
  profiles: { id: string; label: string; agentId: string }[]
): ClaudeAccountTarget[] {
  const key = loginKey(row)
  const legacy = legacyClaudeProfileId(row)
  const claude = profiles.filter((p) => p.agentId === 'claude')
  return [
    ...(legacy && claude.some((p) => p.id === legacy)
      ? [{ id: legacy, label: "Isolate this pane's login (restart in place)", isolate: true }]
      : []),
    ...(key !== '@default' ? [{ id: null, label: 'Default login' }] : []),
    ...claude.filter((p) => p.id !== key).map((p) => ({ id: p.id, label: p.label }))
  ]
}
