/**
 * Pure structured launch builder for Vibechemy.
 *
 * This builder is meant to become the single source of truth later, when the existing
 * string builders (`PresetRegistry.buildLaunchCommand`, `SessionManager.launchCommand`,
 * `SessionManager.spawn` / `switchAccount`, and `tmux.ts` `launchCommand`) are wired to
 * call it. Until then, both builders exist side by side and the equivalence test suite
 * (`src/main/presets/launchSpec/equivalence.test.ts`) is what keeps them from drifting.
 */
import type { Preset } from '../types'
import { applyModelToArgs } from '../agents/models'
import { applySandboxToArgs, presetRequestsFullAccess, type SandboxLevel } from '../agents/sandbox'
import { isClaudeCli } from '../sessions/cliKind'
import {
  CLAUDE_PICKER_NOTICE,
  claudeConversationArgs,
  recoverClaudeLaunchArgs,
  validateCustomClaudeArgs,
  withoutAccountEnv
} from '../sessions/claudeSwitch'
import {
  restoreClaudeLaunch,
  saveClaudeOverrides,
  saveLegacyClaudeOverrides,
  type ClaudeLaunchOverrides
} from '../sessions/claudeLaunch'
import { CLAUDE_UNSET_ENV, type LaunchSpec } from './types'

export interface ClaudeSwitchLaunchInput {
  /** Current role preset used to rebuild briefing/MCP flags; defaults to `input.preset`. */
  rolePreset?: Preset
  /** Saved overrides from the session row, if present. */
  overrides?: ClaudeLaunchOverrides
  /** Raw tmux `#{pane_start_command}` for pre-migration panes without saved overrides. */
  recoveredStartCommand?: string
  /** Verified Claude conversation UUID, or `null` when unverified (opens the resume picker). */
  conversationId: string | null
  /** Whether the target (or source, on rollback) already has a transcript for `conversationId`. */
  hasTranscript: boolean
  /** True when building the rollback command (never attaches `CLAUDE_PICKER_NOTICE`). */
  rollback?: boolean
  /** Environment for the target (or source on rollback), merged after `withoutAccountEnv(preset.env)`. */
  accountEnv?: Record<string, string>
}

export interface BuildLaunchSpecInput {
  preset: Preset
  cwd: string
  /** Per-spawn model override (`ControlPlane.spawnWorker` → `applyModelToArgs`). */
  model?: string | null
  /** Per-spawn reasoning effort override (Codex only, via `applyModelToArgs`). */
  effort?: string | null
  /** Replace the preset's args outright (e.g. sign-in `[]`, Codex reopen, Claude revive). */
  argsOverride?: string[]
  /** Prepend args before `preset.args` when `argsOverride` is omitted (e.g. failover `['--resume']`). */
  argsPrepend?: string[]
  /** Extra environment merged over `preset.env`, before `profileEnv`. */
  envOverride?: Record<string, string>
  /** Explicit Claude profile selection: string = profile, `null` = Default login (strip account env), undefined = preset default. */
  claudeProfileId?: string | null
  /** Prepared Claude profile environment (`CLAUDE_SECURESTORAGE_CONFIG_DIR` + `CLAUDE_CONFIG_DIR`). */
  profileEnv?: Record<string, string>
  /** Explicit sandbox confinement; wins over `preset.sandbox` and role default. */
  sandbox?: SandboxLevel
  /** True when launching inside an Vibechemy-managed worktree (prepends `--trust` for `cursor-agent`). */
  isolated?: boolean
  /** Saved Claude launch overrides (preserves legacy permission flags when `legacy: true`). */
  claudeOverrides?: ClaudeLaunchOverrides
  /** Explicit Claude conversation UUID for fresh Claude launches (omit to use `allocateSessionId`). */
  claudeSessionId?: string | null
  /** Explicit notice line printed before the program starts. */
  notice?: string
  /** Account-switch relaunch (or rollback) parameters matching `SessionManager.switchAccount`. */
  claudeSwitch?: ClaudeSwitchLaunchInput
}

export interface BuildLaunchSpecDeps {
  /** Normalize/resolve `cwd` (main passes `node:path.resolve` to match `tmux.ts:27`). */
  resolveCwd?: (cwd: string) => string
  /** Extract the command basename (main passes `node:path.basename` to match `SessionManager.ts:290`). */
  basename?: (command: string) => string
  /** Mint a fresh Claude conversation UUID when `claudeSessionId` is omitted on a fresh launch. */
  allocateSessionId?: () => string
  /** Compute profile environment from a profile id when `profileEnv` is omitted. */
  resolveProfileEnv?: (profileId: string) => Record<string, string>
}

function posixBasename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1)
}

function requireSessionId(): string {
  throw new Error('A fresh Claude pane requires claudeSessionId or an allocateSessionId dependency')
}

export function buildLaunchSpec(input: BuildLaunchSpecInput, deps: BuildLaunchSpecDeps = {}): LaunchSpec {
  const { preset } = input
  const resolveCwd = deps.resolveCwd ?? ((p: string) => p)
  const basename = deps.basename ?? posixBasename
  const allocateSessionId = deps.allocateSessionId ?? requireSessionId
  const claude = isClaudeCli(preset.command)
  const cwd = resolveCwd(input.cwd)

  if (input.claudeSwitch) {
    if (!claude) throw new Error('Switch account requires a Claude pane')
    const sw = input.claudeSwitch
    const role = sw.rolePreset ?? preset
    let overrides: ClaudeLaunchOverrides
    if (sw.overrides !== undefined) {
      overrides = sw.overrides
    } else if (sw.recoveredStartCommand !== undefined) {
      const recovered = recoverClaudeLaunchArgs(sw.recoveredStartCommand)
      if (!recovered) {
        throw new Error(
          'Cannot safely recover this pane’s original Claude launch arguments. Reopen it before switching accounts.'
        )
      }
      overrides = saveLegacyClaudeOverrides(recovered)
    } else {
      overrides = saveClaudeOverrides(role, undefined)
    }
    const restoredArgs = restoreClaudeLaunch(role, overrides).args
    const resume = !sw.conversationId || sw.hasTranscript
    const args = claudeConversationArgs(restoredArgs, sw.conversationId, resume)
    const targetEnv =
      sw.accountEnv !== undefined
        ? sw.accountEnv
        : input.profileEnv !== undefined
          ? input.profileEnv
          : typeof input.claudeProfileId === 'string' && deps.resolveProfileEnv
            ? deps.resolveProfileEnv(input.claudeProfileId)
            : {}
    const env: Record<string, string> = {
      ...withoutAccountEnv(preset.env ?? {}),
      ...targetEnv
    }
    const notice =
      input.notice !== undefined ? input.notice : !sw.rollback && !sw.conversationId ? CLAUDE_PICKER_NOTICE : undefined
    return {
      file: preset.command,
      args,
      cwd,
      env,
      ...(role.envFromFile && { envFromFile: { ...role.envFromFile } }),
      unsetEnv: [...CLAUDE_UNSET_ENV],
      ...(notice !== undefined ? { notice } : {})
    }
  }

  let effectiveArgsOverride = input.argsOverride
  if (effectiveArgsOverride === undefined && (input.model?.trim() || input.effort?.trim())) {
    const applied = applyModelToArgs(preset.command, preset.args ?? [], input.model, input.effort)
    if (applied === null) {
      throw new Error(
        `spawn_worker: preset ${preset.id} (command "${preset.command}") does not support a model override — omit model/effort or pick a claude/codex/opencode/grok preset`
      )
    }
    effectiveArgsOverride = applied
  }

  if (claude && preset.id.startsWith('custom-')) {
    validateCustomClaudeArgs(preset.args ?? [])
    if (!input.claudeOverrides) validateCustomClaudeArgs(effectiveArgsOverride ?? [])
  }

  const accountProfileId =
    input.claudeProfileId !== undefined ? input.claudeProfileId : (preset.claudeProfileId ?? null)
  if (accountProfileId && !claude) {
    throw new Error('Claude profile requires the Claude CLI')
  }

  const profileEnv =
    input.profileEnv !== undefined
      ? input.profileEnv
      : accountProfileId && deps.resolveProfileEnv
        ? deps.resolveProfileEnv(accountProfileId)
        : {}

  const presetArgs = preset.args ?? []
  const baseArgs = [
    ...(effectiveArgsOverride ?? (input.argsPrepend ? [...input.argsPrepend, ...presetArgs] : presetArgs))
  ]
  if (input.isolated && basename(preset.command) === 'cursor-agent' && !baseArgs.includes('--trust')) {
    baseArgs.unshift('--trust')
  }

  const requestedSandbox =
    input.sandbox ??
    preset.sandbox ??
    (presetRequestsFullAccess(preset.command, baseArgs) ? 'full' : preset.isOrchestrator ? 'full' : 'workspace-write')
  const sandbox =
    input.claudeOverrides?.legacy && claude
      ? { args: baseArgs, applied: false, note: 'Preserved legacy Claude permission arguments' }
      : applySandboxToArgs(preset.command, baseArgs, requestedSandbox)

  const resumeAt = sandbox.args.findIndex((a) => a === '--resume' || a === '-r')
  const resume = resumeAt >= 0
  const requestedId = resume ? sandbox.args[resumeAt + 1] : undefined
  const claudeSessionId = claude
    ? resume
      ? requestedId && !requestedId.startsWith('-')
        ? requestedId
        : null
      : input.claudeSessionId !== undefined
        ? input.claudeSessionId
        : allocateSessionId()
    : null

  const finalArgs = claude ? claudeConversationArgs(sandbox.args, claudeSessionId, resume) : sandbox.args
  const presetEnv = preset.env ?? {}
  const env: Record<string, string> = {
    ...(claude && input.claudeProfileId === null ? withoutAccountEnv(presetEnv) : presetEnv),
    ...input.envOverride,
    ...profileEnv
  }

  return {
    file: preset.command,
    args: finalArgs,
    cwd,
    env,
    ...(preset.envFromFile && { envFromFile: { ...preset.envFromFile } }),
    unsetEnv: claude ? [...CLAUDE_UNSET_ENV] : [],
    ...(input.notice !== undefined ? { notice: input.notice } : {})
  }
}
