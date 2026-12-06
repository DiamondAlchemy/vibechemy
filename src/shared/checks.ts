// Guard for run_check: MCP callers are LLM agents whose context can be poisoned, so a check
// command must be a plain invocation of a known runner — no chaining, no subshells, no redirects.
const ALLOWED_BINS = new Set([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'make',
  'pytest',
  'go',
  'cargo',
  'vitest',
  'jest',
  'tsc',
  'eslint',
  'prettier',
  'ruff',
  'git',
  'echo'
])
const SHELL_META = /[;&|<>`$]/

export type CheckCommand = [string, ...string[]]
type CheckVerdict = { ok: true; argv: CheckCommand } | { ok: false; reason: string }

// Only grouping quotes and escaped literal characters are supported. There is no shell
// expansion: callers execute this argv directly, never the original command string.
function parseArgv(cmd: string): string[] | null {
  const args: string[] = []
  let word = ''
  let quote = ''
  let started = false
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (c === '\\' && quote !== "'") {
      if (++i === cmd.length) return null
      word += cmd[i]
      started = true
    } else if (quote) {
      if (c === quote) quote = ''
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      started = true
    } else if (/\s/.test(c)) {
      if (started) args.push(word)
      word = ''
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (quote) return null
  if (started) args.push(word)
  return args
}

export function vetCheckCmd(cmd: string): CheckVerdict {
  if (typeof cmd !== 'string') return { ok: false, reason: 'command must be a string' }
  if ([...cmd].some((c) => (c < ' ' && c !== '\t') || c === '\x7f'))
    return { ok: false, reason: 'control characters are not allowed in checks' }
  const trimmed = cmd.trim()
  if (!trimmed) return { ok: false, reason: 'empty command' }
  if (SHELL_META.test(trimmed)) return { ok: false, reason: 'shell metacharacters are not allowed in checks' }
  const argv = parseArgv(trimmed)
  if (!argv?.[0]) return { ok: false, reason: 'malformed command arguments' }
  return vetArgv(argv as CheckCommand)
}

// Package-manager options are parsed only in manager positions. After a script's -- they
// belong to that approved project script; applying a global denylist there breaks npm test -- -c.
const MANAGER_FLAGS = new Set([
  '--offline',
  '--no-install',
  '--yes',
  '-y',
  '--no',
  '--silent',
  '-s',
  '--verbose',
  '--ignore-scripts',
  '--no-audit',
  '--no-fund'
])
const MANAGER_VALUES = new Set(['--prefix', '--workspace', '-w', '--dir'])
function managerOptions(args: string[], start: number): number {
  let i = start
  while (i < args.length && args[i].startsWith('-')) {
    const arg = args[i++]
    if (arg === '--') return i
    if (MANAGER_FLAGS.has(arg)) continue
    const eq = arg.indexOf('=')
    if (eq > 0 && MANAGER_VALUES.has(arg.slice(0, eq)) && arg.slice(eq + 1)) continue
    if (MANAGER_VALUES.has(arg) && args[i] && !args[i].startsWith('-')) {
      i++
      continue
    }
    return -1 // unknown placement/arity must not hide an exec subcommand
  }
  return i
}

function vetNode(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--' || !arg.startsWith('-')) return true // script/test filenames and their arguments
    if (
      ['--test', '--test-only', '--test-force-exit', '--trace-warnings', '--no-warnings', '--version', '-v'].includes(
        arg
      )
    )
      continue
    const [flag, value] = arg.split(/=(.*)/s)
    if (flag === '--test-reporter') {
      const reporter = value ?? args[++i]
      if (!['spec', 'tap', 'dot', 'junit', 'lcov'].includes(reporter)) return false
    } else if (['--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-timeout'].includes(flag)) {
      if (!(value ?? args[++i])) return false
    } else return false // includes eval, preload, loaders and custom reporter modules
  }
  return true
}

function vetArgv(argv: CheckCommand): CheckVerdict {
  const [first, ...args] = argv
  // Recognise installed system runners and the project's bin seam, never arbitrary basenames.
  const bin = first.replace(/^(?:\.\/node_modules\/\.bin\/|\/(?:usr\/(?:local\/)?bin|opt\/homebrew\/bin)\/)/, '')
  const reject = (reason: string): CheckVerdict => ({ ok: false, reason })
  if (!ALLOWED_BINS.has(bin)) return reject(`'${bin}' is not an allowed check runner (${[...ALLOWED_BINS].join(', ')})`)
  if (bin === 'node' && !vetNode(args))
    return reject('inline code, module loading and unrecognised Node options are not allowed in checks')
  if (
    bin === 'git' &&
    (args[0] !== 'status' ||
      args.slice(1).some((arg) => !/^(?:--short|-s|--branch|-b|--porcelain(?:=v[12])?)$/.test(arg)))
  )
    return reject('git checks only support status with display flags; configuration and aliases are not allowed')
  if (bin === 'make' && args.some((arg) => !/^[A-Za-z0-9_][A-Za-z0-9_.:/-]*$/.test(arg)))
    return reject('make checks only support plain project targets, without options or variable assignments')
  if (['npm', 'npx', 'pnpm', 'yarn'].includes(bin)) {
    const start = managerOptions(args, 0)
    if (start < 0) return reject('unrecognised package-manager option or option value')
    const action = args[start]
    const nestedStart =
      bin === 'npx' ? start : ['exec', 'dlx'].includes(action) ? managerOptions(args, start + 1) : null
    if (nestedStart !== null) {
      if (nestedStart < 0 || !args[nestedStart])
        return reject('provide an allowed check runner after valid manager options')
      const nested = vetArgv(args.slice(nestedStart) as CheckCommand)
      if (!nested.ok) return nested
    } else if (['pnpm', 'yarn'].includes(bin) && ALLOWED_BINS.has(action)) {
      const nested = vetArgv(args.slice(start) as CheckCommand)
      if (!nested.ok) return nested
    } else {
      const isRun = action === 'run' || action === 'run-script'
      if (!isRun && !['test', 'start', 'build', 'lint', 'typecheck', 'check'].includes(action))
        return reject('provide a project check script or an explicitly validated runner')
      if (isRun && (!args[start + 1] || args[start + 1].startsWith('-'))) return reject('provide a project script name')
      const tail = args.slice(start + (isRun ? 2 : 1))
      const separator = tail.indexOf('--')
      const options = separator < 0 ? tail : tail.slice(0, separator)
      if (managerOptions(options, 0) !== options.length)
        return reject('unrecognised script option; forward script arguments after --')
    }
  }
  return { ok: true, argv }
}
