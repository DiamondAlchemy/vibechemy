/**
 * Structured description of a Vibechemy pane launch.
 *
 * Pure, Node-free domain types shared between the POSIX/tmux renderer and the
 * structured session-host backend. Every cross-backend agent pane launch the app
 * performs today maps onto this type without going through a shell string.
 *
 * Shapes intentionally NOT represented here (do not bend this type for them):
 * - tmux's internal remain-on-exit bootstrap (`exec /bin/sleep 2147483647`)
 * - legacy `exec` prefixes accepted only by `recoverClaudeLaunch`
 * - login-shell CLI probes (`zsh -lc`) and interactive installer one-liners
 */
export interface LaunchSpec {
  /** Executable name or path (argv[0] / spawn file). */
  file: string
  /** Ordered argument list passed directly to `file` without shell interpretation. */
  args: string[]
  /** Working directory for the launched process (resolved absolute path when built in main). */
  cwd: string
  /** Environment variables to set on top of the inherited environment (key insertion order preserved). */
  env: Record<string, string>
  envFromFile?: Record<string, string>
  /** Environment variable names to remove from the inherited environment before applying `env`. */
  unsetEnv: string[]
  /** Optional notice line printed before the program starts (e.g. Claude resume-picker notice). */
  notice?: string
}

/**
 * Structured launch payload accepted by the session host protocol
 * (`src/shared/sessionhost/protocol.ts`: `Launch`).
 */
export interface HostLaunch {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
  envFromFile?: Record<string, string>
  unsetEnv: string[]
}

export type HostLaunchField = keyof LaunchSpec

export interface HostLaunchUnsupported {
  field: HostLaunchField
  reason: string
}

export interface HostLaunchResult {
  launch: HostLaunch
  unsupported: HostLaunchUnsupported[]
}

/**
 * Environment variables always cleared before launching a Claude CLI pane so a
 * default-login pane never inherits a profile selector from the tmux server or host.
 * Mirrors `SessionManager.launchCommand` (`src/main/sessions/SessionManager.ts:485`).
 */
export const CLAUDE_UNSET_ENV = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'] as const
