import { describe, expect, it } from 'vitest'
import { CLAUDE_PICKER_NOTICE } from '@shared/sessions/claudeSwitch'
import { CLAUDE_UNSET_ENV, renderPosixCommand, type LaunchSpec } from './index'
import { parsePosixCommand } from './parsePosix'

const SID = 'ab222222-2222-4222-8222-222222222222'

/** Deterministic PRNG (Mulberry32) so randomized tests are 100% reproducible. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const FUZZ_CHARS = [
  'a',
  'Z',
  '0',
  ' ',
  "'",
  '"',
  '\\',
  '$',
  '`',
  '\n',
  '\r',
  '\t',
  ';',
  '&',
  '|',
  '<',
  '>',
  '(',
  ')',
  '=',
  '-',
  '/',
  '.',
  ':',
  '@',
  '%',
  '+',
  ',',
  '~',
  '*',
  '?',
  '#',
  '!',
  '日',
  'é',
  '’'
]

function randomString(rng: () => number, maxLen: number): string {
  const len = Math.floor(rng() * (maxLen + 1))
  let out = ''
  for (let i = 0; i < len; i++) out += FUZZ_CHARS[Math.floor(rng() * FUZZ_CHARS.length)]
  return out
}

function assertRoundTrip(spec: LaunchSpec): void {
  const rendered = renderPosixCommand(spec)
  const parsed = parsePosixCommand(rendered)
  expect(parsed).toEqual({ ok: true, spec })
  if (parsed.ok) {
    expect(renderPosixCommand(parsed.spec)).toBe(rendered)
  }
}

describe('parsePosixCommand round-trip', () => {
  it('round-trips every structural combination of notice, unsetEnv, env, file, and args', () => {
    const noticeValues: Array<string | undefined> = [undefined, CLAUDE_PICKER_NOTICE, "Don't lose context", '']
    const unsetValues: string[][] = [[], [...CLAUDE_UNSET_ENV]]
    const envValues: Array<Record<string, string>> = [
      {},
      { CLAUDE_SECURESTORAGE_CONFIG_DIR: '/base/profiles/p1', CLAUDE_CONFIG_DIR: '/base/profiles/p1/config' },
      { OPENCODE_THEME: 'dark mode', EMPTY: '', QUOTE: "a'b", EQUALS: 'k=v=2', LINE: 'l1\nl2' }
    ]

    for (const notice of noticeValues) {
      for (const unsetEnv of unsetValues) {
        for (const env of envValues) {
          assertRoundTrip({
            file: 'claude',
            args: ['--model', 'opus', '--session-id', SID],
            cwd: "/tmp/Operator's 日本語 café",
            env,
            unsetEnv,
            ...(notice !== undefined ? { notice } : {})
          })
        }
      }
    }
  })

  it('round-trips tricky quote escapes, backslashes, empty args, and shell words in arg position', () => {
    assertRoundTrip({
      file: '/opt/my tools/agent',
      args: [
        '',
        "'",
        "''",
        "'a'",
        "a'b",
        '\\',
        "\\'",
        '\\\\',
        'say "hi"',
        '$HOME $(whoami) ${PATH}',
        '`uname -a`',
        'line1\nline2\tcol',
        'exec',
        'env',
        '-u',
        'printf',
        'cd',
        'FOO=bar',
        'NAME=two words',
        '--model=opus',
        '; | > < & && ||'
      ],
      cwd: "/tmp/dir ' $HOME `id` ; 日本語",
      env: {
        A_SINGLE: "'",
        B_BACKSLASH_QUOTE: "\\'",
        C_EMPTY: '',
        D_MULTILINE: "line 1\n'line 2'"
      },
      unsetEnv: ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'],
      notice: "Line 1: don't expand $HOME\nLine 2: `id`"
    })
  })

  it('round-trips 600 randomised specs both ways (spec -> string -> spec -> identical string)', () => {
    const rng = makeRng(0x20261127)
    const files = [
      'claude',
      '/opt/homebrew/bin/claude',
      'codex',
      'opencode',
      'cursor-agent',
      'grok',
      'kimi',
      'agy',
      'zsh',
      '/opt/my tools/agent',
      "/opt/Operator's bin/run"
    ]
    const envPool = ['ALPHA', 'BETA_2', 'CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'MC_TOKEN', 'Z_9', '_X']
    const unsetPool = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'OLD_VAR', 'TEMP_1']

    for (let i = 0; i < 600; i++) {
      const file = files[Math.floor(rng() * files.length)]
      const cwd = '/' + randomString(rng, 24)
      const argCount = Math.floor(rng() * 10)
      const args: string[] = []
      for (let j = 0; j < argCount; j++) {
        const pick = rng()
        if (pick < 0.12) args.push('')
        else if (pick < 0.2) args.push(`ARG_${j}=${randomString(rng, 10)}`)
        else args.push(randomString(rng, 22))
      }

      const env: Record<string, string> = {}
      const envCount = Math.floor(rng() * 6)
      for (let k = 0; k < envCount; k++) {
        const key = envPool[Math.floor(rng() * envPool.length)]
        env[key] = rng() < 0.15 ? '' : randomString(rng, 22)
      }

      const unsetEnv: string[] = []
      const unsetCount = Math.floor(rng() * 4)
      for (let u = 0; u < unsetCount; u++) {
        unsetEnv.push(unsetPool[Math.floor(rng() * unsetPool.length)])
      }

      const hasNotice = rng() < 0.25
      const notice = hasNotice ? (rng() < 0.5 ? CLAUDE_PICKER_NOTICE : randomString(rng, 30)) : undefined

      assertRoundTrip({
        file,
        args,
        cwd,
        env,
        unsetEnv,
        ...(notice !== undefined ? { notice } : {})
      })
    }
  })
})

describe('parsePosixCommand documented grammar ambiguities', () => {
  it('proves renderer collision when file looks like NAME=value after env assignments; parser chooses greedy env', () => {
    const asTwoEnvVars: LaunchSpec = {
      file: 'claude',
      args: [],
      cwd: '/repo',
      env: { A: '1', B: '2' },
      unsetEnv: []
    }
    const asProgramWithEquals: LaunchSpec = {
      file: 'B=2',
      args: ['claude'],
      cwd: '/repo',
      env: { A: '1' },
      unsetEnv: []
    }

    const renderedA = renderPosixCommand(asTwoEnvVars)
    const renderedB = renderPosixCommand(asProgramWithEquals)
    // Two distinct specs produce the exact same string byte for byte.
    expect(renderedA).toBe('cd -- /repo && env A=1 B=2 claude')
    expect(renderedB).toBe(renderedA)

    // Explicit parser choice: match POSIX `env` and consume B=2 as an env assignment.
    const parsed = parsePosixCommand(renderedA)
    expect(parsed).toEqual({ ok: true, spec: asTwoEnvVars })
    if (parsed.ok) expect(renderPosixCommand(parsed.spec)).toBe(renderedA)
  })

  it('refuses a lone NAME=value program after env assignments (matching POSIX env)', () => {
    const spec: LaunchSpec = {
      file: 'B=2',
      args: [],
      cwd: '/repo',
      env: { A: '1' },
      unsetEnv: []
    }
    const rendered = renderPosixCommand(spec)
    expect(rendered).toBe('cd -- /repo && env A=1 B=2')

    const parsed = parsePosixCommand(rendered)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toMatch(/position \d+/)
  })

  it('proves renderer collision for file="env" and file="-u"; parser chooses the env prefix', () => {
    const envPrefixSpec: LaunchSpec = {
      file: 'claude',
      args: [],
      cwd: '/repo',
      env: { A: '1' },
      unsetEnv: []
    }
    const fileNamedEnv: LaunchSpec = {
      file: 'env',
      args: ['A=1', 'claude'],
      cwd: '/repo',
      env: {},
      unsetEnv: []
    }
    expect(renderPosixCommand(fileNamedEnv)).toBe(renderPosixCommand(envPrefixSpec))
    expect(parsePosixCommand(renderPosixCommand(fileNamedEnv))).toEqual({ ok: true, spec: envPrefixSpec })

    const twoUnsets: LaunchSpec = {
      file: 'claude',
      args: [],
      cwd: '/repo',
      env: {},
      unsetEnv: ['A', 'B']
    }
    const fileNamedDashU: LaunchSpec = {
      file: '-u',
      args: ['B', 'claude'],
      cwd: '/repo',
      env: {},
      unsetEnv: ['A']
    }
    expect(renderPosixCommand(fileNamedDashU)).toBe(renderPosixCommand(twoUnsets))
    expect(parsePosixCommand(renderPosixCommand(fileNamedDashU))).toEqual({ ok: true, spec: twoUnsets })
  })

  it('refuses bare NAME=value at file position with no env prefix (POSIX sh assignment syntax)', () => {
    const spec: LaunchSpec = {
      file: 'FOO=bar',
      args: ['claude'],
      cwd: '/repo',
      env: {},
      unsetEnv: []
    }
    const rendered = renderPosixCommand(spec)
    expect(rendered).toBe('cd -- /repo && FOO=bar claude')

    const parsed = parsePosixCommand(rendered)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.reason).toMatch(/position 15\b/)
  })

  it('parses NAME=value arguments right after a normal file unambiguously (even after env assignments)', () => {
    assertRoundTrip({
      file: 'claude',
      args: ['B=2', 'C=three words', '--model=opus', 'D='],
      cwd: '/repo',
      env: { A: '1' },
      unsetEnv: [...CLAUDE_UNSET_ENV]
    })

    // A path-qualified executable whose directory contains `=` is accepted when no env prefix precedes it.
    assertRoundTrip({
      file: '/opt/pkg=1/bin/agent',
      args: ['FOO=bar'],
      cwd: '/repo',
      env: {},
      unsetEnv: []
    })
  })
})

describe('parsePosixCommand hostile string refusals (with position)', () => {
  const hostileCases: Array<[label: string, input: string, expectedPos: number]> = [
    // Missing or different cd guard
    ['empty string', '', 0],
    ['missing cd guard', 'claude --model opus', 1],
    ['cd without --', 'cd /repo && claude', 3],
    ['cd with -P flag', 'cd -P -- /repo && claude', 4],
    ['cd with semicolon instead of &&', 'cd -- /repo; claude', 11],
    ['cd with || instead of &&', 'cd -- /repo || claude', 12],
    ['cd with single & instead of &&', 'cd -- /repo & claude', 13],
    ['empty quoted cwd', "cd -- '' && claude", 6],
    ['truncated cd guard', 'cd -- /repo', 11],

    // && twice
    ['double cd && guard', 'cd -- /repo && cd -- /other && claude', 15],
    ['trailing && chaining', 'cd -- /repo && claude && id', 22],
    ['trailing && after env launch', 'cd -- /repo && env A=1 claude && true', 30],

    // Shell metacharacters outside quotes
    ['semicolon command injection', 'cd -- /repo && claude; id', 21],
    ['semicolon as separate token', 'cd -- /repo && claude ; id', 22],
    ['pipe outside quotes', 'cd -- /repo && claude | cat', 22],
    ['logical OR outside quotes', 'cd -- /repo && claude || true', 22],
    ['stdout redirect >', 'cd -- /repo && claude > /tmp/out', 22],
    ['append redirect >>', 'cd -- /repo && claude >> /tmp/out', 22],
    ['stderr redirect 2>', 'cd -- /repo && claude 2>/dev/null', 23],
    ['stdin redirect <', 'cd -- /repo && claude < /etc/passwd', 22],
    ['background ampersand &', 'cd -- /repo && claude &', 22],
    ['backtick command substitution', 'cd -- /repo && claude `id`', 22],
    ['dollar-paren command substitution', 'cd -- /repo && claude $(id)', 22],
    ['bare variable expansion', 'cd -- /repo && claude $HOME', 22],
    ['command substitution in cwd', 'cd -- $(pwd) && claude', 6],
    ['command substitution in env value', 'cd -- /repo && env A=$(id) claude', 21],
    ['glob wildcard outside quotes', 'cd -- /repo && claude *.ts', 22],
    ['tilde expansion outside quotes', 'cd -- /repo && claude ~/secret', 22],
    ['subshell parens outside quotes', 'cd -- /repo && (claude)', 15],

    // Double quotes
    ['double-quoted cwd', 'cd -- "/repo" && claude', 6],
    ['double-quoted program', 'cd -- /repo && "claude"', 15],
    ['double-quoted argument', 'cd -- /repo && claude --model "opus"', 30],
    ['double-quoted env value', 'cd -- /repo && env A="1" claude', 21],
    ['double-quoted printf format', 'cd -- /repo && printf "%s\\n" \'hi\'; claude', 22],

    // Backslash outside the single '\'' escape
    ['bare backslash before arg', 'cd -- /repo && claude \\arg', 22],
    ['backslash space escape', 'cd -- /repo && claude two\\ words', 25],
    ['broken single-quote escape missing reopen', "cd -- /repo && claude 'a'\\'b", 25],
    ['double backslash in quote escape', "cd -- /repo && claude 'a'\\\\''b'", 25],
    ['backslash line continuation', 'cd -- /repo && claude \\\n--model opus', 22],

    // Unterminated & malformed quotes
    ['unterminated cwd quote', "cd -- '/repo && claude", 6],
    ['unterminated arg quote', "cd -- /repo && claude 'broken", 22],
    ['unterminated after quote escape', "cd -- /repo && claude 'a'\\''", 22],
    ['unterminated notice quote', "cd -- /repo && printf '%s\\n' 'broken", 29],
    ['unterminated env value quote', "cd -- /repo && env A='broken claude", 21],
    ['adjacent single-quoted strings', "cd -- /repo && claude 'a''b'", 25],
    ['bare text glued after quote', "cd -- /repo && claude 'a'b", 25],
    ['quote glued after bare text', "cd -- /repo && claude a'b'", 23],

    // Invalid environment names and malformed env blocks
    ['env name starting with digit', 'cd -- /repo && env 1BAD=1 claude', 19],
    ['env name with hyphen', 'cd -- /repo && env BAD-KEY=1 claude', 19],
    ['empty env name before =', 'cd -- /repo && env =1 claude', 19],
    ['invalid second env name', 'cd -- /repo && env A=1 BAD-KEY=2 claude', 23],
    ['duplicate env key', 'cd -- /repo && env A=1 A=2 claude', 23],
    ['missing env value after =', 'cd -- /repo && env A= claude', 21],
    ['quoted env assignment token', "cd -- /repo && env 'A=1' claude", 19],
    ['invalid unset env name (digit)', 'cd -- /repo && env -u 1BAD claude', 22],
    ['invalid unset env name (hyphen)', 'cd -- /repo && env -u BAD-KEY claude', 22],
    ['empty unset env name', "cd -- /repo && env -u '' claude", 22],
    ['unsupported env -i flag', 'cd -- /repo && env -i claude', 19],
    ['unsupported env -- flag', 'cd -- /repo && env -- claude', 19],
    ['bare env with no assignments', 'cd -- /repo && env claude', 19],
    ['two env -u blocks', 'cd -- /repo && env -u A env -u B claude', 28],
    ['two env K=V blocks', 'cd -- /repo && env A=1 env B=2 claude', 23],
    ['env K=V followed by -u', 'cd -- /repo && env A=1 -u B claude', 23],
    ['env -u followed by K=V without second env', 'cd -- /repo && env -u A B=1 claude', 24],

    // Empty program
    ['empty after cd guard', 'cd -- /repo && ', 15],
    ['empty quoted program', "cd -- /repo && ''", 15],
    ['missing program after env -u', 'cd -- /repo && env -u A', 23],
    ['missing program after env K=V', 'cd -- /repo && env A=1', 22],
    ['missing program after notice', "cd -- /repo && printf '%s\\n' 'hi'; ", 35],

    // exec or other unlisted words before program
    ['tmux bootstrap exec /bin/sleep', 'cd -- /repo && exec /bin/sleep 2147483647', 15],
    ['exec before claude', 'cd -- /repo && exec claude --model opus', 15],
    ['exec after env -u', 'cd -- /repo && env -u CLAUDE_CONFIG_DIR exec claude', 40],
    ['nohup before program', 'cd -- /repo && nohup claude', 15],
    ['command builtin before program', 'cd -- /repo && command claude', 15],
    ['eval builtin before program', 'cd -- /repo && eval claude', 15],
    ['export builtin before program', 'cd -- /repo && export A=1', 15],
    ['two printf notices', "cd -- /repo && printf '%s\\n' 'a'; printf '%s\\n' 'b'; claude", 34],
    ['printf with wrong format', "cd -- /repo && printf '%s' 'a'; claude", 25],
    ['printf with unquoted notice', "cd -- /repo && printf '%s\\n' bare; claude", 29],
    ['printf without semicolon', "cd -- /repo && printf '%s\\n' 'a' claude", 32],

    // Near-misses: extra spaces, tabs, newlines, NUL bytes, trailing whitespace
    ['leading space', ' cd -- /repo && claude', 0],
    ['trailing space', 'cd -- /repo && claude ', 21],
    ['extra space after cd', 'cd  -- /repo && claude', 3],
    ['extra space after --', 'cd --  /repo && claude', 6],
    ['extra space before &&', 'cd -- /repo  && claude', 12],
    ['extra space after &&', 'cd -- /repo &&  claude', 15],
    ['extra space between args', 'cd -- /repo && claude  --model opus', 22],
    ['extra space after env', 'cd -- /repo && env  A=1 claude', 19],
    ['extra space after -u', 'cd -- /repo && env -u  A claude', 22],
    ['extra space after notice semicolon', "cd -- /repo && printf '%s\\n' 'hi';  claude", 35],
    ['tab between args', 'cd -- /repo && claude\t--model opus', 21],
    ['tab after --', 'cd --\t/repo && claude', 5],
    ['newline outside quotes', 'cd -- /repo && claude\n--model opus', 21],
    ['trailing newline', 'cd -- /repo && claude\n', 21],
    ['carriage return outside quotes', 'cd -- /repo && claude\r', 21],
    ['NUL byte at end', 'cd -- /repo && claude\0', 21],
    ['NUL byte inside single quotes', "cd -- /repo && claude 'a\0b'", 24]
  ]

  it(`refuses all ${hostileCases.length} hostile strings and names the exact position`, () => {
    expect(hostileCases.length).toBeGreaterThanOrEqual(40)
    for (const [label, input, expectedPos] of hostileCases) {
      const result = parsePosixCommand(input)
      expect(result.ok, `Expected refusal for "${label}" (${JSON.stringify(input)})`).toBe(false)
      if (!result.ok) {
        expect(
          result.reason,
          `Expected position ${expectedPos} in reason for "${label}", got: ${result.reason}`
        ).toContain(`position ${expectedPos}`)
      }
    }
  })
})
