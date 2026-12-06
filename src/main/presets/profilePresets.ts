import { profileLaunchEnv } from './claudeProfileConfig'
import type { Preset } from '@shared/types'
import { type AgentProfile, profilePresetIds } from '@shared/agents/profiles'
import { MODEL_DEFAULTS, modelSettingKey } from '@shared/agents/models'

const DEFAULT_CLAUDE_LEAD_MODEL = MODEL_DEFAULTS[modelSettingKey('claude', 'lead')]
const DEFAULT_CLAUDE_WORKER_MODEL = MODEL_DEFAULTS[modelSettingKey('claude', 'worker')]
import { ORCHESTRATOR_BRIEFING } from '../orchestrator/setup'

// Retain the credential path export for existing callers. Config migration is lazy at spawn.
export { profileCredsDir } from './claudeProfileConfig'

const CLAUDE_COLOR = '#d97757'

/**
 * Materialize the account-profile roster into presets. v1 handles agentId 'claude': each profile
 * becomes an orchestrator lead (product MCP via the shared --mcp-config; isolated creds via
 * CLAUDE_CONFIG_DIR + CLAUDE_SECURESTORAGE_CONFIG_DIR), and role 'both' also yields a spawnable
 * worker on that same account. Unknown agentIds are skipped (added in later verticals — see the
 * plan doc). Rewritten on boot + live on the settingsSet for `agent.profiles`.
 */
export function presetsFromProfiles(
  profiles: AgentProfile[],
  opts: { mcpConfigPath: string; baseDir: string; leadModel?: string; workerModel?: string }
): Preset[] {
  const out: Preset[] = []
  for (const p of profiles) {
    if (p.agentId !== 'claude') continue // v1: Claude only
    const env = profileLaunchEnv(opts.baseDir, p.id)
    const ids = profilePresetIds(p)
    // The account’s role selects the configured lead or worker model. Users can change those
    // defaults in Settings and override a worker’s model per spawn or with /model.
    const orchModel = opts.leadModel ?? DEFAULT_CLAUDE_LEAD_MODEL
    const workerModel = opts.workerModel ?? DEFAULT_CLAUDE_WORKER_MODEL
    out.push({
      id: ids.orch,
      name: p.label,
      command: 'claude',
      args: ['--model', orchModel, '--mcp-config', opts.mcpConfigPath, '--append-system-prompt', ORCHESTRATOR_BRIEFING],
      env,
      claudeProfileId: p.id,
      isSeed: true,
      isOrchestrator: true,
      color: CLAUDE_COLOR
    })
    if (p.role === 'both') {
      out.push({
        id: ids.worker,
        name: p.label,
        command: 'claude',
        args: ['--model', workerModel],
        env,
        claudeProfileId: p.id,
        isSeed: true,
        color: CLAUDE_COLOR
      })
    }
  }
  return out
}
