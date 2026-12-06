import type { LaunchSpec } from './types'

/**
 * POSIX single-quote escaping matching `shellQuote` in
 * `src/main/presets/PresetRegistry.ts:8-11` byte for byte.
 *
 * Duplicated here because `src/shared/` must remain independent of `src/main/`.
 * Kept pinned against `PresetRegistry.shellQuote` by the equivalence test suite.
 */
export function posixShellQuote(s: string): string {
  if (s.length > 0 && /^[A-Za-z0-9_/.:=@%+,-]+$/.test(s)) return s
  return `'` + s.replace(/'/g, `'\\''`) + `'`
}

/**
 * Always-quoted POSIX single-quote literal, matching the `'...'` framing used for
 * `CLAUDE_PICKER_NOTICE` in `src/main/sessions/SessionManager.ts:627` while safely
 * escaping any embedded ASCII single quotes.
 */
function singleQuoteAlways(s: string): string {
  return `'` + s.replace(/'/g, `'\\''`) + `'`
}

/**
 * Render the inner program string handed to `tmux.newDetachedSession` and
 * `tmux.respawnPane` (everything after `cd -- <cwd> && `):
 *
 *   [printf '%s\n' '<notice>'; ][env -u U1 -u U2 ][env K1=V1 ... ]<file>[ <arg1> ...]
 *
 * Preserves the exact two-`env` composition produced today when both `unsetEnv`
 * (`SessionManager.launchCommand`, line 485) and `env` (`PresetRegistry.buildLaunchCommand`,
 * lines 82-85) are non-empty, as well as the exact key order and quoting rules.
 */
export function renderPosixProgram(spec: Pick<LaunchSpec, 'file' | 'args' | 'env' | 'unsetEnv' | 'notice'>): string {
  const parts: string[] = []
  const keys = Object.keys(spec.env)
  if (keys.length > 0) {
    parts.push('env')
    for (const k of keys) parts.push(`${k}=${posixShellQuote(spec.env[k])}`)
  }
  parts.push(posixShellQuote(spec.file))
  for (const a of spec.args) parts.push(posixShellQuote(a))

  let command = parts.join(' ')

  if (spec.unsetEnv.length > 0) {
    const unsets = spec.unsetEnv.map((name) => `-u ${posixShellQuote(name)}`).join(' ')
    command = `env ${unsets} ${command}`
  }

  if (spec.notice !== undefined) {
    command = `printf '%s\\n' ${singleQuoteAlways(spec.notice)}; ${command}`
  }

  return command
}

/**
 * Render the complete POSIX shell command string that Vibechemy passes to tmux's
 * `new-session` / `respawn-pane` (`src/main/sessions/tmux.ts:26-28`), including the
 * `cd -- <cwd> &&` guard, `printf` notice, `env -u`, `env K=V`, executable and arguments.
 */
export function renderPosixCommand(spec: LaunchSpec): string {
  return `cd -- ${posixShellQuote(spec.cwd)} && ${renderPosixProgram(spec)}`
}
