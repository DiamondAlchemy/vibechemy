import type { LaunchSpec } from './types'

export type ParsePosixResult = { ok: true; spec: LaunchSpec } | { ok: false; reason: string }

const SAFE_BARE_CHAR = /^[A-Za-z0-9_/.:=@%+,-]$/
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Shell built-ins and pre-command keywords that must never be accepted as `<file>`
 * when they appear before a program (`tmux.ts:183` `exec /bin/sleep`, legacy `exec`,
 * duplicate `env` / `printf` / `cd`, or POSIX prefix built-ins).
 */
const DISALLOWED_PROGRAM_WORDS = new Set([
  'exec',
  'env',
  'printf',
  'cd',
  'export',
  'unset',
  'command',
  'builtin',
  'eval',
  'source',
  '.',
  'nohup',
  'time'
])

const CD_PREFIX = 'cd -- '
const AND_SEP = ' && '
const NOTICE_PREFIX = "printf '%s\\n' "
const NOTICE_SEP = '; '

function formatChar(ch: string): string {
  if (ch === '\0') return 'NUL'
  if (ch === '\t') return 'TAB'
  if (ch === '\n') return 'LF'
  if (ch === '\r') return 'CR'
  return JSON.stringify(ch)
}

/**
 * Exact inverse of `renderPosixCommand` (`src/shared/launch/posix.ts`).
 *
 * Accepts strictly the canonical machine-generated form and nothing else:
 *
 *   cd -- <word> && [printf '%s\n' <quoted>; ][env -u <word> ... ][env <name>=<word> ... ]<word>[ <word> ...]
 *
 * where:
 * - `<word>` is either a bare token matching `[A-Za-z0-9_/.:=@%+,-]+` or a single-quoted
 *   string using only the POSIX `'\''` escape for literal single quotes;
 * - `<quoted>` is a single-quoted string using only the `'\''` escape;
 * - `<name>` is a bare POSIX environment variable name matching `[A-Za-z_][A-Za-z0-9_]*`.
 *
 * Never evaluates shell syntax: no variable expansion, globbing, command substitution,
 * double quotes, pipes, redirections, continuation lines, extra whitespace, or NUL bytes.
 * Every refusal includes the 0-based character position of the offending syntax.
 *
 * Explicit resolution of inherent renderer ambiguities (see `parsePosix.test.ts`):
 * 1. `env A=1 B=2 claude`: `renderPosixCommand` produces this exact string for both
 *    `{ env: { A: '1', B: '2' }, file: 'claude', args: [] }` and
 *    `{ env: { A: '1' }, file: 'B=2', args: ['claude'] }` (because `=` is unquoted and
 *    `env` emits no `--`). Following POSIX `env`, the parser consumes every leading
 *    `<name>=<word>` greedily as an environment assignment.
 * 2. `env A=1 claude` / `env -u A claude`: also matches a hypothetical `file: 'env'` with
 *    those args. The parser always interprets leading `env` as the env prefix, and refuses
 *    bare `env` as `<file>`.
 * 3. `env -u A -u B claude`: greedily consumes every `-u <word>` pair as `unsetEnv`,
 *    matching POSIX `env` rather than treating `-u` as `<file>`.
 * 4. Bare `NAME=value` at `<file>` position with no `env` prefix (`cd -- /repo && FOO=bar claude`):
 *    refused because POSIX `sh` parses it as an inline shell assignment outside canonical form.
 * 5. Arguments matching `NAME=value` AFTER a valid `<file>` (e.g. `env A=1 claude FOO=bar`)
 *    are unambiguous and parsed into `args`.
 */
export function parsePosixCommand(command: string): ParsePosixResult {
  const nulAt = command.indexOf('\0')
  if (nulAt >= 0) {
    return { ok: false, reason: `Unexpected NUL byte at position ${nulAt}` }
  }

  let pos = 0

  const fail = (reason: string): ParsePosixResult => ({ ok: false, reason })

  const matchLiteral = (expected: string, label: string): ParsePosixResult | null => {
    for (let i = 0; i < expected.length; i++) {
      if (pos + i >= command.length || command[pos + i] !== expected[i]) {
        return fail(`Expected ${label} at position ${pos + i}`)
      }
    }
    pos += expected.length
    return null
  }

  const parseSingleQuoted = (): { ok: true; value: string } | { ok: false; reason: string } => {
    const start = pos
    if (command[pos] !== "'") {
      return { ok: false, reason: `Expected single-quoted string at position ${pos}` }
    }
    pos++ // opening quote
    let value = ''
    for (;;) {
      while (pos < command.length && command[pos] !== "'") {
        value += command[pos]
        pos++
      }
      if (pos >= command.length) {
        return { ok: false, reason: `Unterminated single-quoted string starting at position ${start}` }
      }
      pos++ // closing quote
      if (command[pos] === '\\' && command[pos + 1] === "'" && command[pos + 2] === "'") {
        value += "'"
        pos += 3 // consumed \' and re-opening '
        continue
      }
      return { ok: true, value }
    }
  }

  const parseBare = (): { ok: true; value: string } | { ok: false; reason: string } => {
    const start = pos
    while (pos < command.length && SAFE_BARE_CHAR.test(command[pos])) {
      pos++
    }
    if (pos === start) {
      const found = pos < command.length ? formatChar(command[pos]) : 'end of input'
      return { ok: false, reason: `Unexpected ${found} at position ${pos}` }
    }
    return { ok: true, value: command.slice(start, pos) }
  }

  const parseWord = (): { ok: true; value: string; quoted: boolean } | { ok: false; reason: string } => {
    if (pos >= command.length) {
      return { ok: false, reason: `Unexpected end of input at position ${pos}` }
    }
    if (command[pos] === "'") {
      const q = parseSingleQuoted()
      if (!q.ok) return q
      return { ok: true, value: q.value, quoted: true }
    }
    const b = parseBare()
    if (!b.ok) return b
    return { ok: true, value: b.value, quoted: false }
  }

  /** Peek the bare word at `pos` without advancing, or null if `pos` is not at a bare word. */
  const peekBareWord = (): { value: string; end: number } | null => {
    if (pos >= command.length || !SAFE_BARE_CHAR.test(command[pos])) return null
    let end = pos
    while (end < command.length && SAFE_BARE_CHAR.test(command[end])) end++
    return { value: command.slice(pos, end), end }
  }

  const consumeSingleSpace = (context: string): ParsePosixResult | null => {
    if (pos >= command.length) {
      return fail(`Unexpected end of input (${context}) at position ${pos}`)
    }
    if (command[pos] !== ' ') {
      return fail(`Unexpected character ${formatChar(command[pos])} (${context}) at position ${pos}`)
    }
    pos++
    if (pos < command.length && command[pos] === ' ') {
      return fail(`Unexpected extra space at position ${pos}`)
    }
    return null
  }

  // 1. Canonical `cd -- <word> && ` guard.
  const cdErr = matchLiteral(CD_PREFIX, '"cd -- " guard')
  if (cdErr) return cdErr

  const cwdPos = pos
  const cwdWord = parseWord()
  if (!cwdWord.ok) return cwdWord
  if (cwdWord.value.length === 0) {
    return fail(`Empty working directory at position ${cwdPos}`)
  }

  const andErr = matchLiteral(AND_SEP, '" && " separator after cd guard')
  if (andErr) return andErr

  if (pos >= command.length) {
    return fail(`Empty program after cd guard at position ${pos}`)
  }

  // 2. Optional notice prefix: `printf '%s\n' <quoted>; `
  let notice: string | undefined
  const afterCdWord = peekBareWord()
  if (afterCdWord && afterCdWord.value === 'printf') {
    const noticePrefixErr = matchLiteral(NOTICE_PREFIX, '"printf \'%s\\\\n\' " notice prefix')
    if (noticePrefixErr) return noticePrefixErr

    if (pos >= command.length || command[pos] !== "'") {
      return fail(`Expected single-quoted notice after printf at position ${pos}`)
    }
    const noticeWord = parseSingleQuoted()
    if (!noticeWord.ok) return noticeWord
    notice = noticeWord.value

    const sepErr = matchLiteral(NOTICE_SEP, '"; " after notice')
    if (sepErr) return sepErr

    if (pos >= command.length) {
      return fail(`Empty program after notice at position ${pos}`)
    }
    if (command[pos] === ' ') {
      return fail(`Unexpected extra space at position ${pos}`)
    }
  }

  // 3. Optional `[env -u <word> ... ]` and optional `[env <name>=<word> ... ]`.
  const unsetEnv: string[] = []
  const env: Record<string, string> = {}

  const parseEnvAssignments = (): ParsePosixResult | null => {
    let count = 0
    const seen = new Set<string>()
    for (;;) {
      if (pos >= command.length) {
        return fail(`Missing program after env assignments at position ${pos}`)
      }
      if (command[pos] === ' ') {
        return fail(`Unexpected extra space at position ${pos}`)
      }
      if (command[pos] === "'") {
        if (count === 0) {
          return fail(`Expected NAME=VALUE assignment after "env" at position ${pos}`)
        }
        return null
      }

      const token = peekBareWord()
      if (!token) {
        return fail(`Unexpected character ${formatChar(command[pos])} at position ${pos}`)
      }
      if (token.value === '-u') {
        return fail(
          count === 0
            ? `Unexpected "-u" in env assignment block at position ${pos}`
            : `Unexpected "-u" after env assignments; env -u must precede env NAME=VALUE at position ${pos}`
        )
      }

      const eqRel = token.value.indexOf('=')
      if (eqRel < 0) {
        if (count === 0) {
          return fail(`Expected NAME=VALUE assignment after "env" at position ${pos}`)
        }
        return null
      }

      const nameStart = pos
      const name = token.value.slice(0, eqRel)
      if (!ENV_NAME_RE.test(name)) {
        return fail(`Invalid environment variable name ${JSON.stringify(name)} at position ${nameStart}`)
      }
      if (seen.has(name)) {
        return fail(`Duplicate environment variable ${JSON.stringify(name)} at position ${nameStart}`)
      }

      pos = nameStart + eqRel + 1 // right after '='
      if (pos >= command.length || command[pos] === ' ') {
        return fail(`Expected value after "${name}=" at position ${pos}`)
      }
      const valWord = parseWord()
      if (!valWord.ok) return valWord

      seen.add(name)
      env[name] = valWord.value
      count++

      if (pos >= command.length) {
        return fail(`Missing program after env assignments at position ${pos}`)
      }
      const spaceErr = consumeSingleSpace('after env assignment')
      if (spaceErr) return spaceErr
    }
  }

  let parsedEnvBlock = false
  const firstEnvWord = peekBareWord()
  if (firstEnvWord && firstEnvWord.value === 'env') {
    pos = firstEnvWord.end
    const spErr = consumeSingleSpace('after "env"')
    if (spErr) return spErr
    if (pos >= command.length) {
      return fail(`Empty program after "env" at position ${pos}`)
    }

    const nextAfterEnv = peekBareWord()
    if (nextAfterEnv && nextAfterEnv.value === '-u') {
      // Unset prefix: `env -u <word> [-u <word> ...] `
      for (;;) {
        const flagWord = peekBareWord()
        if (!flagWord || flagWord.value !== '-u') break
        pos = flagWord.end
        const flagSpaceErr = consumeSingleSpace('after "-u"')
        if (flagSpaceErr) return flagSpaceErr

        const namePos = pos
        const nameWord = parseWord()
        if (!nameWord.ok) return nameWord
        if (!ENV_NAME_RE.test(nameWord.value)) {
          return fail(`Invalid environment variable name ${JSON.stringify(nameWord.value)} at position ${namePos}`)
        }
        unsetEnv.push(nameWord.value)

        if (pos >= command.length) {
          return fail(`Missing program after "env -u" at position ${pos}`)
        }
        const afterUnsetErr = consumeSingleSpace('after "env -u" name')
        if (afterUnsetErr) return afterUnsetErr
      }
    } else {
      // Only env assignments (no `env -u` prefix).
      const envErr = parseEnvAssignments()
      if (envErr) return envErr
      parsedEnvBlock = true
    }
  }

  // Optional second `env <name>=<word> ... ` immediately after `env -u ... `.
  if (!parsedEnvBlock) {
    const secondEnvWord = peekBareWord()
    if (secondEnvWord && secondEnvWord.value === 'env') {
      pos = secondEnvWord.end
      const spErr = consumeSingleSpace('after "env"')
      if (spErr) return spErr
      const envErr = parseEnvAssignments()
      if (envErr) return envErr
    }
  }

  // 4. Program executable `<word>` and optional arguments `(" " <word>)*`.
  if (pos >= command.length) {
    return fail(`Empty program at position ${pos}`)
  }
  if (command[pos] === ' ') {
    return fail(`Unexpected extra space at position ${pos}`)
  }

  const filePos = pos
  const fileWord = parseWord()
  if (!fileWord.ok) return fileWord

  if (fileWord.value.length === 0) {
    return fail(`Empty program at position ${filePos}`)
  }
  if (DISALLOWED_PROGRAM_WORDS.has(fileWord.value)) {
    return fail(`Disallowed shell word ${JSON.stringify(fileWord.value)} before program at position ${filePos}`)
  }
  if (!fileWord.quoted) {
    const eqAt = fileWord.value.indexOf('=')
    if (eqAt >= 0 && !fileWord.value.slice(0, eqAt).includes('/')) {
      const lhs = fileWord.value.slice(0, eqAt)
      return fail(
        ENV_NAME_RE.test(lhs)
          ? `Unexpected environment assignment ${JSON.stringify(fileWord.value)} without "env" at position ${filePos}`
          : `Invalid environment variable name ${JSON.stringify(lhs)} at position ${filePos}`
      )
    }
  }

  const args: string[] = []
  while (pos < command.length) {
    if (command[pos] !== ' ') {
      return fail(`Unexpected character ${formatChar(command[pos])} at position ${pos}`)
    }
    const spacePos = pos
    pos++
    if (pos >= command.length) {
      return fail(`Trailing space at position ${spacePos}`)
    }
    if (command[pos] === ' ') {
      return fail(`Unexpected extra space at position ${pos}`)
    }
    const argWord = parseWord()
    if (!argWord.ok) return argWord
    args.push(argWord.value)
  }

  const spec: LaunchSpec = {
    file: fileWord.value,
    args,
    cwd: cwdWord.value,
    env,
    unsetEnv,
    ...(notice !== undefined ? { notice } : {})
  }
  return { ok: true, spec }
}
