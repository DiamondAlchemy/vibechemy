import type { LaunchSpec } from './types'
import { FileEnvError, fileEnvIssue, fileEnvReadMessage } from './envFromFile'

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

type Program = Omit<LaunchSpec, 'cwd'>

// fish treats backslashes specially even in single quotes. Escape each literal backslash
// outside the quotes, just as we do for an apostrophe. The outer shell only passes argv to sh.
function outerWord(value: string): string {
  return "'" + value.replace(/['\\!]/g, (ch) => "'\\" + ch + "'") + "'"
}

// Non-ASCII whitespace and controls matched by the host's [\s\p{Cc}]. POSIX character
// classes vary by locale. Match complete UTF-8 sequences in the C locale on the shell side.
const utf8BreakPatterns = [
  '\\302[\\200-\\240]', // U+0080..00A0
  '\\341\\232\\200', // U+1680
  '\\342\\200[\\200-\\212\\250\\251\\257]', // U+2000..200A, 2028, 2029, 202F
  '\\342\\201\\237', // U+205F
  '\\343\\200\\200', // U+3000
  '\\357\\273\\277' // U+FEFF
]
  .map((bytes) => `*$(printf '${bytes}')*`)
  .join('|')

function validFileValue(name: string): string {
  // The subshell keeps the pane's locale and environment intact. printf only sees fixed patterns,
  // and ordinary ASCII tokens skip those patterns altogether.
  return (
    `(candidate="$${name}"; LC_ALL=C; case "$candidate" in ""|*[[:space:][:cntrl:]]*) false;; ` +
    `*[![:print:]]*) case "$candidate" in ${utf8BreakPatterns}) false;; *) true;; esac;; *) true;; esac)`
  )
}

function renderFileProgram(spec: Program, platform?: string): string {
  const issue = fileEnvIssue(spec, platform ?? 'posix')
  if (issue) throw new FileEnvError(issue)
  const script = ['set +x']
  const argv: string[] = []
  if (spec.notice !== undefined) {
    script.push('printf "%s\\n" "$1"', 'shift')
    argv.push(spec.notice)
  }
  for (const name of spec.unsetEnv) {
    script.push('unset "$1" || exit 1', 'shift')
    argv.push(name)
  }
  for (const [name, value] of Object.entries(spec.env)) {
    script.push('export "$1" || exit 1', 'shift')
    argv.push(name + '=' + value)
  }
  for (const [name, file] of Object.entries(spec.envFromFile ?? {})) {
    // A same-user process could swap in a FIFO between the regular-file check and the read, stalling
    // this pane. We accept that race since the same user can already read or delete the file.
    // Shell variables cannot hold NUL. Map it to CR on stdin so the case pattern also rejects it.
    const read = name + '=$(LC_ALL=C /usr/bin/tr "\\000" "\\015" < "$1")'
    script.push(
      `if [ -f "$1" ] && ${read} && ${validFileValue(name)}; then export ${name} || exit 1; ` +
        `else printf "${fileEnvReadMessage(name, '%s')}\\n" "$1" >&2; exit 1; fi`,
      'shift'
    )
    argv.push(file)
  }
  script.push('exec "$@"')
  const words = [script.join('; '), 'sh', ...argv, spec.file, ...spec.args]
  return 'exec /bin/sh -c ' + words.map(outerWord).join(' ')
}

/**
 * Render the inner program string handed to `tmux.newDetachedSession` and
 * `tmux.respawnPane` (everything after `cd -- <cwd> && `):
 *
 *   [printf '%s\n' '<notice>'; ][env -u U1 -u U2 ][env K1=V1 ... ]<file>[ <arg1> ...]
 *
 * File-backed programs run a checked read under /bin/sh before exec.
 * Ordinary programs preserve the exact two-`env` composition when both `unsetEnv`
 * (`SessionManager.launchCommand`, line 485) and `env` (`PresetRegistry.buildLaunchCommand`,
 * lines 82-85) are non-empty, as well as the exact key order and quoting rules.
 */
export function renderPosixProgram(spec: Program, platform?: string): string {
  if (spec.envFromFile && Object.keys(spec.envFromFile).length) return renderFileProgram(spec, platform)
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
export function renderPosixCommand(spec: LaunchSpec, platform?: string): string {
  return `cd -- ${posixShellQuote(spec.cwd)} && ${renderPosixProgram(spec, platform)}`
}
