import { describe, expect, it } from 'vitest'
import {
  CLAUDE_PICKER_NOTICE,
  claudeRoleArgs,
  recoverClaudeLaunch,
  recoverClaudeLaunchArgs
} from '@shared/sessions/claudeSwitch'
import {
  CLAUDE_UNSET_ENV,
  buildLaunchSpec,
  posixShellQuote,
  renderPosixCommand,
  renderPosixProgram,
  toHostLaunch,
  type LaunchSpec
} from './index'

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

const NASTY_CHARS = [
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
  'é'
]

function randomString(rng: () => number, maxLen: number): string {
  const len = Math.floor(rng() * (maxLen + 1))
  let out = ''
  for (let i = 0; i < len; i++) {
    out += NASTY_CHARS[Math.floor(rng() * NASTY_CHARS.length)]
  }
  return out
}

/** Mimic tmux's C/JSON quoting of `#{pane_start_command}`, including escaping `$` and `` ` ``. */
function tmuxSerialize(command: string): string {
  return JSON.stringify(command).replace(/[$`]/g, '\\$&')
}

describe('posixShellQuote and renderPosixCommand', () => {
  it('leaves safe bare tokens unquoted and quotes empty/special strings', () => {
    expect(posixShellQuote('claude')).toBe('claude')
    expect(posixShellQuote('/tmp/plain')).toBe('/tmp/plain')
    expect(posixShellQuote('zai-coding-plan/glm-5.3')).toBe('zai-coding-plan/glm-5.3')
    expect(posixShellQuote('--model=opus')).toBe('--model=opus')
    expect(posixShellQuote('a_b/c.d:e=f@g%h+i,j-k')).toBe('a_b/c.d:e=f@g%h+i,j-k')

    expect(posixShellQuote('')).toBe("''")
    expect(posixShellQuote('two words')).toBe("'two words'")
    expect(posixShellQuote("Operator's work")).toBe("'Operator'\\''s work'")
    expect(posixShellQuote('say "hi"')).toBe('\'say "hi"\'')
    expect(posixShellQuote('a\\b')).toBe("'a\\b'")
    expect(posixShellQuote('$HOME')).toBe("'$HOME'")
    expect(posixShellQuote('`id`')).toBe("'`id`'")
    expect(posixShellQuote('line1\nline2')).toBe("'line1\nline2'")
    expect(posixShellQuote('/tmp/日本語 café')).toBe("'/tmp/日本語 café'")
  })

  it('renders all four combinations of unsetEnv and env in exact order', () => {
    expect(
      renderPosixProgram({
        file: 'claude',
        args: ['--model', 'opus'],
        env: {},
        unsetEnv: []
      })
    ).toBe('claude --model opus')

    expect(
      renderPosixProgram({
        file: 'opencode',
        args: ['-m', 'zai/glm-4.6'],
        env: { OPENCODE_THEME: 'dark mode' },
        unsetEnv: []
      })
    ).toBe("env OPENCODE_THEME='dark mode' opencode -m zai/glm-4.6")

    expect(
      renderPosixProgram({
        file: 'claude',
        args: ['--model', 'opus', '--session-id', SID],
        env: {},
        unsetEnv: [...CLAUDE_UNSET_ENV]
      })
    ).toBe(`env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR claude --model opus --session-id ${SID}`)

    expect(
      renderPosixProgram({
        file: 'claude',
        args: ['--model', 'opus', '--session-id', SID],
        env: {
          CLAUDE_SECURESTORAGE_CONFIG_DIR: '/base/profiles/p1',
          CLAUDE_CONFIG_DIR: '/base/profiles/p1/config'
        },
        unsetEnv: [...CLAUDE_UNSET_ENV]
      })
    ).toBe(
      `env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR env CLAUDE_SECURESTORAGE_CONFIG_DIR=/base/profiles/p1 CLAUDE_CONFIG_DIR=/base/profiles/p1/config claude --model opus --session-id ${SID}`
    )
  })

  it('renders cd guard and notice prefix in exact tmux order', () => {
    const spec: LaunchSpec = {
      file: 'claude',
      args: ['--model', 'opus', '--resume'],
      cwd: "/tmp/Operator's 日本語 café",
      env: {},
      unsetEnv: [...CLAUDE_UNSET_ENV],
      notice: CLAUDE_PICKER_NOTICE
    }
    expect(renderPosixCommand(spec)).toBe(
      `cd -- '/tmp/Operator'\\''s 日本語 café' && printf '%s\\n' '${CLAUDE_PICKER_NOTICE}'; env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR claude --model opus --resume`
    )
  })

  it('escapes ASCII single quotes in notice lines safely', () => {
    const spec: LaunchSpec = {
      file: 'claude',
      args: ['--resume'],
      cwd: '/repo',
      env: {},
      unsetEnv: [],
      notice: "Don't lose context"
    }
    expect(renderPosixCommand(spec)).toBe("cd -- /repo && printf '%s\\n' 'Don'\\''t lose context'; claude --resume")
  })
})

describe('toHostLaunch', () => {
  it('converts a standard launch spec cleanly and clones mutable collections', () => {
    const spec: LaunchSpec = {
      file: 'claude',
      args: ['--model', 'opus', '--session-id', SID],
      cwd: '/repo',
      env: { CLAUDE_CONFIG_DIR: '/p/p1/config', TERM: 'xterm-256color' },
      unsetEnv: [...CLAUDE_UNSET_ENV]
    }
    const result = toHostLaunch(spec)
    expect(result.unsupported).toEqual([])
    expect(result.launch).toEqual({
      file: 'claude',
      args: ['--model', 'opus', '--session-id', SID],
      cwd: '/repo',
      env: { CLAUDE_CONFIG_DIR: '/p/p1/config', TERM: 'xterm-256color' },
      unsetEnv: ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR']
    })

    result.launch.args.push('--extra')
    result.launch.env.ADDED = '1'
    result.launch.unsetEnv.push('FOO')
    expect(spec.args).toEqual(['--model', 'opus', '--session-id', SID])
    expect(spec.env).toEqual({ CLAUDE_CONFIG_DIR: '/p/p1/config', TERM: 'xterm-256color' })
    expect(spec.unsetEnv).toEqual(['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'])
  })

  it('copies file references as data and detects Windows name collisions without revealing values', () => {
    const spec: LaunchSpec = {
      file: 'agent',
      args: [],
      cwd: 'C:\\work',
      env: {},
      unsetEnv: [],
      envFromFile: { KEY: 'C:\\work\\token' }
    }
    const result = toHostLaunch(spec, { platform: 'win32' })
    expect(result.unsupported).toEqual([])
    expect(result.launch.env).toEqual({})
    expect(result.launch.envFromFile).toEqual(spec.envFromFile)
    expect(result.launch.envFromFile).not.toBe(spec.envFromFile)
    const conflicts = toHostLaunch({ ...spec, env: { Key: 'fake-conflicting-value' } }, { platform: 'win32' })
    expect(conflicts.unsupported).toEqual([
      { field: 'envFromFile', reason: 'The launch specifies KEY more than once.' }
    ])
    const relative = toHostLaunch({ ...spec, envFromFile: { KEY: 'C:relative' } }, { platform: 'win32' })
    expect(relative.unsupported[0].field).toBe('envFromFile')
  })

  it('reports notice as unsupported and omits it from host launch', () => {
    const spec: LaunchSpec = {
      file: 'claude',
      args: ['--model', 'opus', '--resume'],
      cwd: '/repo',
      env: {},
      unsetEnv: [...CLAUDE_UNSET_ENV],
      notice: CLAUDE_PICKER_NOTICE
    }
    const result = toHostLaunch(spec)
    expect(result.unsupported).toHaveLength(1)
    expect(result.unsupported[0].field).toBe('notice')
    expect(result.launch).toEqual({
      file: 'claude',
      args: ['--model', 'opus', '--resume'],
      cwd: '/repo',
      env: {},
      unsetEnv: ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR']
    })
  })

  it('reports protocol violations: empty file/cwd, NUL bytes, and TERM overrides', () => {
    const result = toHostLaunch({
      file: '',
      args: ['ok', 'bad\0arg'],
      cwd: '',
      env: { TERM: 'dumb', 'K\0': 'v', BAD: 'x\0y' },
      unsetEnv: ['TERM', 'U\0']
    })
    const fields = result.unsupported.map((u) => u.field)
    expect(fields).toEqual(['file', 'cwd', 'args', 'env', 'env', 'env', 'unsetEnv', 'unsetEnv'])

    const nulFileCwd = toHostLaunch({
      file: 'bin\0x',
      args: [],
      cwd: '/tmp/\0dir',
      env: { '': 'empty-key', 'A=B': 'eq-key' },
      unsetEnv: []
    })
    expect(nulFileCwd.unsupported.map((u) => u.field)).toEqual(['file', 'cwd', 'env', 'env'])
  })

  it('reports Windows-specific host limits when platform is win32', () => {
    const result = toHostLaunch(
      {
        file: 'C:\\tools\\claude.cmd',
        args: [],
        cwd: 'C:\\repo',
        env: { foo: '1', FOO: '2', term: 'vt100' },
        unsetEnv: ['term']
      },
      { platform: 'win32' }
    )
    // An exactly named .cmd is started by the host through the command interpreter.
    expect(result.unsupported.map((u) => u.field)).toEqual(['env', 'env', 'unsetEnv'])

    for (const file of ['C:\\tools\\claude.cmd.', 'claude.BAT ', 'C:\\tools\\claude.cmd\\'])
      expect(
        toHostLaunch({ file, args: [], cwd: 'C:\\repo', env: {}, unsetEnv: [] }, { platform: 'win32' }).unsupported,
        file
      ).toEqual([
        {
          field: 'file',
          reason:
            'Windows session host refuses a .bat or .cmd file named with a stream, a trailing dot or space, or a trailing separator.'
        }
      ])

    // An explicitly named launcher whose path or arguments hold a refused character is refused here,
    // with the host's own sentence, before the launch is sent to the host.
    const win = (file: string, args: string[]): unknown[] =>
      toHostLaunch({ file, args, cwd: 'C:\\repo', env: {}, unsetEnv: [] }, { platform: 'win32' }).unsupported
    expect(win('C:\\tools\\opencode.cmd', ['-m', '50%'])).toEqual([
      {
        field: 'args',
        reason:
          'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently'
      }
    ])
    expect(win('C:\\a^b\\tool.BAT', [])).toEqual([
      {
        field: 'file',
        reason: 'Cannot start the .bat launcher: its path holds a caret (^), which cmd.exe would read differently'
      }
    ])
    expect(win('opencode.cmd', ['-m', 'zai-coding-plan/glm-5.3'])).toEqual([])
    // An ampersand: refused in the launcher's path, passed in an argument, as the host does (item 6).
    expect(win('C:\\Profiles\\R&D\\npm\\opencode.cmd', [])).toEqual([
      {
        field: 'file',
        reason:
          'Cannot start the .cmd launcher: its path holds an ampersand (&), and a launcher that reads its own folder unquoted (as npm writes them) would run the rest of the path as a command'
      }
    ])
    expect(win('opencode.cmd', ['a&b'])).toEqual([])
    // The same static rule as the host: a device prefix is refused as typed; the line
    // length only for a full path, since the host resolves a relative name first.
    expect(win('\\\\?\\C:\\dir\\opencode.cmd', [])).toEqual([
      {
        field: 'file',
        reason: 'Cannot start the .cmd launcher: its path does not start with a drive letter or a network share'
      }
    ])
    expect(win('C:\\tools\\opencode.cmd', ['x'.repeat(7001)])).toEqual([
      {
        field: 'args',
        reason:
          'Cannot start the .cmd launcher: the command line is too long for a launcher (more than 7000 characters after /c)'
      }
    ])
    expect(win('opencode.cmd', ['x'.repeat(7001)])).toEqual([])
    // A NUL is reported once, as the protocol's refusal, not again as a control character.
    expect(win('C:\\tools\\open\0code.cmd', [])).toEqual([
      { field: 'file', reason: 'Session host protocol rejects NUL bytes in launch strings (file).' }
    ])
    expect(win('C:\\tools\\opencode.cmd', ['a\0b'])).toEqual([
      { field: 'args', reason: 'Session host protocol rejects NUL bytes in launch strings (args[0]).' }
    ])
    // A bare name may resolve to a native program, and a non-Windows launch is not a launcher: the
    // host alone judges those.
    expect(win('opencode', ['-m', '50%'])).toEqual([])
    expect(
      toHostLaunch(
        { file: '/bin/tool.cmd', args: ['50%'], cwd: '/repo', env: {}, unsetEnv: [] },
        { platform: 'darwin' }
      ).unsupported
    ).toEqual([])

    const ads = toHostLaunch(
      {
        file: 'script.bat:zone.identifier',
        args: [],
        cwd: 'C:\\repo',
        env: {},
        unsetEnv: []
      },
      { platform: 'win32' }
    )
    expect(ads.unsupported.map((u) => u.field)).toEqual(['file'])
  })
})

describe('round-trip with claudeSwitch.ts recoverClaudeLaunch', () => {
  const supportedCases: Array<{ name: string; spec: LaunchSpec }> = [
    {
      name: 'default claude-opus fresh spawn with session id',
      spec: buildLaunchSpec({
        preset: { id: 'claude-opus', name: 'Claude · Opus', command: 'claude', args: ['--model', 'opus'], env: {} },
        cwd: '/repo',
        claudeSessionId: SID
      })
    },
    {
      name: 'claude-fable with read-only sandbox',
      spec: buildLaunchSpec({
        preset: {
          id: 'claude-fable',
          name: 'Claude · Fable',
          command: 'claude',
          args: ['--model', 'claude-fable-5'],
          env: {}
        },
        cwd: '/repo',
        sandbox: 'read-only',
        claudeSessionId: SID
      })
    },
    {
      name: 'claude account-profile worker (double env: env -u ... env K=V)',
      spec: buildLaunchSpec({
        preset: {
          id: 'profile-p1',
          name: 'Work',
          command: 'claude',
          args: ['--model', 'opus'],
          env: {
            CLAUDE_SECURESTORAGE_CONFIG_DIR: '/home/operator/.vibechemy/profiles/p1',
            CLAUDE_CONFIG_DIR: '/home/operator/.vibechemy/profiles/p1/config'
          },
          claudeProfileId: 'p1'
        },
        cwd: '/repo',
        sandbox: 'full',
        claudeSessionId: SID
      })
    },
    {
      name: 'claude orchestrator with multiline briefing, quotes, dollar signs and backticks',
      spec: buildLaunchSpec({
        preset: {
          id: 'orchestrator',
          name: 'Claude',
          command: 'claude',
          args: [
            '--mcp-config',
            '/home/operator/My Projects/mcp config.json',
            '--append-system-prompt',
            'Line 1: don\'t expand $HOME or `whoami`\nLine 2: "quoted" \\ backslash'
          ],
          env: {},
          isOrchestrator: true
        },
        cwd: "/home/operator/Operator's 日本語 café",
        claudeSessionId: SID
      })
    },
    {
      name: 'absolute /opt/homebrew/bin/claude binary path with --resume id',
      spec: {
        file: '/opt/homebrew/bin/claude',
        args: ['--model', 'sonnet', '--permission-mode', 'plan', '--resume', SID],
        cwd: '/tmp/dir; $HOME `id`',
        env: { CUSTOM_VAR: "a 'b' $c `d`\ne", EMPTY_VAR: '' },
        unsetEnv: [...CLAUDE_UNSET_ENV]
      }
    },
    {
      name: 'claude args containing spaces, quotes, backslashes, dollar, backtick, newline, empty string',
      spec: {
        file: 'claude',
        args: [
          '--model',
          'sonnet',
          '--append-system-prompt',
          'spaces here',
          '--x-single',
          "it's 'quoted'",
          '--x-double',
          'say "hello"',
          '--x-backslash',
          'c:\\path\\to\\file\\',
          '--x-dollar',
          '$HOME $(not-run)',
          '--x-backtick',
          '`uname -a`',
          '--x-newline',
          'first\nsecond\nthird',
          '--x-empty',
          '',
          '--session-id',
          SID
        ],
        cwd: "/tmp/Operator's 日本語 café",
        env: {
          CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/Operator's profiles/p1",
          CLAUDE_CONFIG_DIR: "/tmp/Operator's profiles/p1/config"
        },
        unsetEnv: [...CLAUDE_UNSET_ENV]
      }
    },
    {
      name: 'claude resume picker without notice (revive)',
      spec: buildLaunchSpec({
        preset: { id: 'claude-opus', name: 'Claude · Opus', command: 'claude', args: ['--model', 'opus'], env: {} },
        cwd: '/repo',
        argsOverride: ['--model', 'opus', '--resume']
      })
    }
  ]

  for (const tc of supportedCases) {
    it(`round-trips raw and tmux-serialized: ${tc.name}`, () => {
      const rendered = renderPosixCommand(tc.spec)
      const expectedRoleArgs = claudeRoleArgs(tc.spec.args)

      expect(recoverClaudeLaunchArgs(rendered)).toEqual(expectedRoleArgs)
      expect(recoverClaudeLaunchArgs(JSON.stringify(rendered))).toEqual(expectedRoleArgs)
      expect(recoverClaudeLaunchArgs(tmuxSerialize(rendered))).toEqual(expectedRoleArgs)

      const full = recoverClaudeLaunch(rendered)
      expect(full).not.toBeNull()
      expect(full!.args).toEqual(expectedRoleArgs)
      expect(full!.prefix.at(-1)).toBe(tc.spec.file)
    })
  }

  it('round-trips 250 randomised Claude specs through recoverClaudeLaunchArgs (raw and serialized)', () => {
    const rng = makeRng(0x1a0c2026)
    const files = ['claude', '/opt/homebrew/bin/claude', '/home/operator/My Bin/claude']
    const envNames = ['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'MC_FLAG', 'EXTRA_1', 'Z_KEY']

    for (let i = 0; i < 250; i++) {
      const file = files[Math.floor(rng() * files.length)]
      const cwd = '/' + randomString(rng, 24)
      const argCount = Math.floor(rng() * 8)
      const roleArgs: string[] = []
      for (let j = 0; j < argCount; j++) {
        // Avoid generating conversation flags or values that claudeRoleArgs intentionally strips.
        const val = randomString(rng, 20)
        roleArgs.push(`--opt-${j}`, val)
      }
      const mode = i % 3
      const args =
        mode === 0
          ? [...roleArgs, '--session-id', SID]
          : mode === 1
            ? [...roleArgs, '--resume', SID]
            : [...roleArgs, '--resume']

      const env: Record<string, string> = {}
      const envCount = Math.floor(rng() * envNames.length)
      for (let k = 0; k < envCount; k++) {
        env[envNames[k]] = randomString(rng, 24)
      }
      const unsetEnv = rng() < 0.75 ? [...CLAUDE_UNSET_ENV] : []
      const spec: LaunchSpec = { file, args, cwd, env, unsetEnv }

      const rendered = renderPosixCommand(spec)
      const expected = claudeRoleArgs(spec.args)
      expect(recoverClaudeLaunchArgs(rendered)).toEqual(expected)
      expect(recoverClaudeLaunchArgs(JSON.stringify(rendered))).toEqual(expected)
      expect(recoverClaudeLaunchArgs(tmuxSerialize(rendered))).toEqual(expected)
    }
  })

  it('returns null for shapes recoverClaudeLaunch deliberately refuses', () => {
    // 1. Non-Claude binary
    expect(
      recoverClaudeLaunch(
        renderPosixCommand({
          file: 'codex',
          args: ['-s', 'workspace-write'],
          cwd: '/repo',
          env: {},
          unsetEnv: []
        })
      )
    ).toBeNull()

    // 2. Notice prefix (contains unquoted `;`, rejected by claudeSwitch.ts:71)
    expect(
      recoverClaudeLaunch(
        renderPosixCommand({
          file: 'claude',
          args: ['--model', 'opus', '--resume'],
          cwd: '/repo',
          env: {},
          unsetEnv: [...CLAUDE_UNSET_ENV],
          notice: CLAUDE_PICKER_NOTICE
        })
      )
    ).toBeNull()

    // 3. Relative cwd (claudeSwitch.ts:63 requires absolute leading `/`)
    expect(
      recoverClaudeLaunch(
        renderPosixCommand({
          file: 'claude',
          args: ['--model', 'opus'],
          cwd: 'relative/work',
          env: {},
          unsetEnv: [...CLAUDE_UNSET_ENV]
        })
      )
    ).toBeNull()

    // 4. Non-identifier env var key (claudeSwitch.ts:91 requires [A-Za-z_][A-Za-z0-9_]*)
    expect(
      recoverClaudeLaunch(
        renderPosixCommand({
          file: 'claude',
          args: ['--model', 'opus'],
          cwd: '/repo',
          env: { 'BAD-KEY': 'val' },
          unsetEnv: []
        })
      )
    ).toBeNull()

    // 5. Command exceeding 256 KiB parser cap (claudeSwitch.ts:7)
    expect(
      recoverClaudeLaunch(
        renderPosixCommand({
          file: 'claude',
          args: ['--append-system-prompt', 'x'.repeat(260 * 1024)],
          cwd: '/repo',
          env: {},
          unsetEnv: []
        })
      )
    ).toBeNull()
  })
})
