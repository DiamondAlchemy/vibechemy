import type { Preset } from '../types'
import { applySandboxToArgs, presetRequestsFullAccess, type SandboxLevel } from '../agents/sandbox'
import { claudeRoleArgs } from './claudeSwitch'

export interface ClaudeLaunchOverrides {
  version: 2
  args: string[]
  /** Legacy argv is a running snapshot: preserve permissions, including their absence. */
  legacy?: true
  custom?: string[]
  sandbox?: SandboxLevel
}
const roleFlags = new Set(['--append-system-prompt', '--mcp-config'])
const overrideFlags = new Set([
  '--model',
  '--permission-mode',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions'
])
const booleans = new Set(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions'])
function groups(args: string[]): string[][] {
  const out: string[][] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    out.push(
      a.startsWith('--') && !a.includes('=') && !booleans.has(a) && args[i + 1] && !args[i + 1].startsWith('-')
        ? [a, args[++i]]
        : [a]
    )
  }
  return out
}
const key = (a: string[]): string => a[0].split('=')[0]
export function saveClaudeOverrides(
  preset: Preset,
  explicit: string[] | undefined,
  sandbox?: SandboxLevel
): ClaudeLaunchOverrides {
  const raw = claudeRoleArgs(explicit ?? preset.args)
  return {
    version: 2,
    args: explicit
      ? groups(raw)
          .filter((g) => overrideFlags.has(key(g)))
          .flat()
      : [],
    ...(preset.id.startsWith('custom-')
      ? {
          custom: groups(raw)
            .filter((g) => !roleFlags.has(key(g)))
            .flat()
        }
      : {}),
    ...(sandbox ? { sandbox } : {})
  }
}
/** A legacy snapshot cannot distinguish old role defaults from intentional overrides. Preserve
 * its non-role arguments exactly; only current briefing/MCP and conversation selection change. */
export function saveLegacyClaudeOverrides(args: string[], sandbox?: SandboxLevel): ClaudeLaunchOverrides {
  return {
    version: 2,
    legacy: true,
    args: groups(claudeRoleArgs(args))
      .filter((g) => !roleFlags.has(key(g)))
      .flat(),
    ...(sandbox ? { sandbox } : {})
  }
}
export function restoreClaudeLaunch(
  preset: Preset,
  overrides: ClaudeLaunchOverrides
): { args: string[]; sandbox: SandboxLevel } {
  const current = groups(claudeRoleArgs(preset.args))
  const edits = groups(overrides.args)
  const edited = new Set(edits.map(key))
  const base = overrides.legacy
    ? [...edits.filter((g) => !roleFlags.has(key(g))), ...current.filter((g) => roleFlags.has(key(g)))].flat()
    : overrides.custom
      ? [
          ...groups(overrides.custom).filter((g) => !roleFlags.has(key(g))),
          ...current.filter((g) => roleFlags.has(key(g)))
        ].flat()
      : [...current.filter((g) => !edited.has(key(g))), ...edits].flat()
  const sandbox =
    overrides.sandbox ??
    preset.sandbox ??
    (presetRequestsFullAccess(preset.command, base) || preset.isOrchestrator ? 'full' : 'workspace-write')
  return { args: overrides.legacy ? base : applySandboxToArgs(preset.command, base, sandbox).args, sandbox }
}
