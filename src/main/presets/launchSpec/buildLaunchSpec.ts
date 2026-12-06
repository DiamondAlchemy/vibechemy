/**
 * Main-process entry point for building a structured `LaunchSpec`.
 *
 * This builder is meant to become the single source of truth later, when
 * `PresetRegistry.buildLaunchCommand`, `SessionManager`, and `tmux.ts` are rewired
 * to call it. Until then, two builders exist side by side and `equivalence.test.ts`
 * in this folder is what keeps them from drifting.
 */
import { basename, resolve } from 'node:path'
import { v4 as uuid } from 'uuid'
import { buildLaunchSpec as buildLaunchSpecCore, type BuildLaunchSpecInput, type LaunchSpec } from '@shared/launch'
import { profileLaunchEnv } from '../claudeProfileConfig'

export interface MainBuildLaunchSpecInput extends BuildLaunchSpecInput {
  /**
   * Optional base directory (e.g. `~/.vibechemy`) used to derive lexical
   * `CLAUDE_SECURESTORAGE_CONFIG_DIR` / `CLAUDE_CONFIG_DIR` via `profileLaunchEnv`
   * when `profileEnv` is not supplied directly.
   */
  profileBaseDir?: string
}

/**
 * Build a `LaunchSpec` in the main process using `node:path.resolve` for `cwd`
 * (matching `tmux.ts:27`), `node:path.basename` for `cursor-agent` detection
 * (matching `SessionManager.ts:290`), `uuid` for fresh Claude conversation ids
 * (matching `SessionManager.ts:311`), and `profileLaunchEnv` when `profileBaseDir`
 * is provided.
 */
export function buildLaunchSpec(input: MainBuildLaunchSpecInput): LaunchSpec {
  const { profileBaseDir, ...coreInput } = input
  return buildLaunchSpecCore(coreInput, {
    resolveCwd: resolve,
    basename,
    allocateSessionId: uuid,
    resolveProfileEnv: profileBaseDir ? (profileId) => profileLaunchEnv(profileBaseDir, profileId) : undefined
  })
}
