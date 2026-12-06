import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { win32 } from 'node:path'
import type { AgentStatus } from '@shared/agents/catalog'
import { repairPath, repairWindowsPath } from '../boot/pathRepair'
import { launcherCommand, resolveExecutable, type Probes } from '../sessionhost/launch'
import { AgentSetupService } from './AgentSetupService'
import {
  CLAUDE_PROFILES_WINDOWS_NOTE,
  probeWindowsFamilies,
  windowsRoute,
  type ProgramRun,
  type RunProgram
} from './windowsAgentProbe'

// The Windows probe with every file and process probe injected; win32 paths, so it runs on the Mac.
const HOME = 'C:\\Profiles\\Test User' // a space, on purpose
const LOCAL_BIN = win32.join(HOME, '.local', 'bin')
const ROAMING = win32.join(HOME, 'AppData', 'Roaming')
const LOCAL = win32.join(HOME, 'AppData', 'Local')
const NPM = win32.join(ROAMING, 'npm')
const AGY = win32.join(LOCAL, 'agy', 'bin')
const COMSPEC = 'C:\\WINDOWS\\system32\\cmd.exe'

// Every swallowed error is logged once; a missing program logs nothing.
let warn: MockInstance<typeof console.warn>
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

interface Call {
  file: string
  args: string[]
  timeout: number
  verbatim: boolean
}

interface Rig {
  env: Record<string, string | undefined>
  calls: Call[]
  probes: Probes
  probe: () => Promise<Record<string, AgentStatus>>
  install: (dir: string, file: string) => void
}

function rig(opts: {
  files: string[]
  dirs?: string[]
  path?: string[]
  signIn?: string[]
  answer?: (file: string, args: string[]) => Promise<ProgramRun>
  limits?: { version: number; auth: number; grace: number }
  exists?: (path: string) => boolean
  refreshPath?: (env: Record<string, string | undefined>) => void
}): Rig {
  const files = new Set([...opts.files, COMSPEC].map((f) => f.toLowerCase())) // the interpreter exists
  const dirs = new Set([HOME, LOCAL_BIN, NPM, ...(opts.dirs ?? [])].map((d) => d.toLowerCase()))
  const signIn = new Set((opts.signIn ?? []).map((f) => f.toLowerCase()))
  const env: Record<string, string | undefined> = {
    Path: (opts.path ?? [LOCAL_BIN, NPM]).join(';'),
    ComSpec: COMSPEC,
    USERPROFILE: HOME,
    APPDATA: ROAMING,
    LOCALAPPDATA: LOCAL
  }
  const calls: Call[] = []
  const versionLine = (file: string): ProgramRun => ({ ok: true, stdout: `${win32.basename(file)} 1.2.3\r\nmore\r\n` })
  const run: RunProgram = (file, args, { timeout, verbatim }) => {
    calls.push({ file, args, timeout, verbatim })
    return opts.answer ? opts.answer(file, args) : Promise.resolve(versionLine(file))
  }
  const probes = {
    directory: (p: string) => dirs.has(p.toLowerCase()),
    executable: (p: string) => files.has(p.toLowerCase())
  }
  const service = new AgentSetupService(() => [], {
    platform: 'win32',
    env,
    refreshPath: opts.refreshPath ?? ((e) => repairWindowsPath(e, probes.directory)),
    cwd: HOME,
    probes,
    run,
    exists: opts.exists ?? ((p) => signIn.has(p.toLowerCase())),
    home: HOME,
    limits: opts.limits
  })
  const probe = async (): Promise<Record<string, AgentStatus>> =>
    Object.fromEntries((await service.probeAll()).map((row) => [row.id, row]))
  /** Something appears on disk after boot (a vendor installer ran). */
  const install = (dir: string, file: string): void => {
    dirs.add(dir.toLowerCase())
    files.add(file.toLowerCase())
  }
  return { env, calls, probes, probe, install }
}

describe('Agents page on Windows', () => {
  it('reports a native .exe as installed, runs it directly and types its sign-in by full path', async () => {
    const claude = win32.join(LOCAL_BIN, 'claude.exe')
    const { calls, probe } = rig({ files: [claude], signIn: [win32.join(HOME, '.claude', '.credentials.json')] })
    const row = (await probe()).claude
    expect(row).toMatchObject({
      installed: true,
      version: 'claude.exe 1.2.3',
      authed: true,
      install: 'irm https://claude.ai/install.ps1 | iex',
      login: '& "C:\\Profiles\\Test User\\.local\\bin\\claude.exe"'
    })
    expect(row).not.toHaveProperty('launcher')
    expect(calls).toContainEqual({ file: claude, args: ['--version'], timeout: 8_000, verbatim: false })
    // Nothing goes through a shell, and no probe ever names /bin/zsh.
    expect(calls.every((c) => c.file !== '/bin/zsh' && c.file !== COMSPEC)).toBe(true)
  })

  it('reports a .cmd launcher the host starts as installed, probed exactly as a pane starts it', async () => {
    const codex = win32.join(NPM, 'codex.cmd')
    const { calls, probe } = rig({ files: [codex, win32.join(NPM, 'codex.ps1'), win32.join(NPM, 'codex')] })
    const row = (await probe()).codex
    expect(row).toMatchObject({ installed: true, version: 'cmd.exe 1.2.3', authed: false })
    expect(row).not.toHaveProperty('launcher')
    expect(row).not.toHaveProperty('launcherRefusal')
    expect(row.login).toBe('& "C:\\Profiles\\Test User\\AppData\\Roaming\\npm\\codex.cmd" login')
    // Node cannot start a .cmd itself: the version runs through the command interpreter, verbatim,
    // on the same line builder the session host uses for a pane.
    expect(calls).toContainEqual({
      file: COMSPEC,
      args: ['/d', '/s', '/c', '""C:\\Profiles\\Test User\\AppData\\Roaming\\npm\\codex.cmd" "--version""'],
      timeout: 8_000,
      verbatim: true
    })
    expect(calls[0].args).toEqual(launcherCommand(codex, ['--version'], COMSPEC).args)
  })

  it('reads Cursor installed after boot from its own folder, and runs its status probe through cmd.exe', async () => {
    const folder = win32.join(LOCAL, 'cursor-agent')
    const cursor = win32.join(folder, 'cursor-agent.cmd')
    const { env, calls, probe, install } = rig({
      files: [],
      answer: async (_file, args) => ({
        ok: true,
        stdout: args[3].includes('status') ? 'Logged in as x' : '2026.11.22'
      })
    })
    expect((await probe()).cursor.installed).toBe(false)
    install(folder, cursor) // the vendor's installer ran while the app was open
    const row = (await probe()).cursor
    expect(row).toMatchObject({ installed: true, version: '2026.11.22', authed: true, login: `& "${cursor}" login` })
    expect(env.Path!.split(';').at(-1)).toBe(folder)
    expect(calls.map((c) => c.args[3])).toContain(`""${cursor}" "status""`)
  })

  it('keeps the launcher-only state for a launcher the host refuses, with its reason, and runs nothing', async () => {
    const odd = 'C:\\Tools\\caret^dir'
    const codex = win32.join(odd, 'codex.cmd')
    const { calls, probe } = rig({ files: [codex], dirs: [odd], path: [odd] })
    const row = (await probe()).codex
    expect(row).toMatchObject({
      installed: false,
      launcher: codex,
      launcherRefusal: 'its path holds a caret (^), which cmd.exe would read differently',
      version: null,
      install: undefined
    })
    expect(calls).toEqual([])
  })

  it('reports a family that is not found with its Windows install line and runs nothing for it', async () => {
    const { calls, probe } = rig({ files: [] })
    const rows = await probe()
    expect(rows.grok).toMatchObject({ installed: false, version: null, authed: null, login: undefined })
    expect(rows.grok).not.toHaveProperty('launcher')
    expect(rows.grok.install).toBe('irm https://x.ai/cli/install.ps1 | iex')
    expect(rows.opencode.install).toBe('npm.cmd i -g opencode-ai')
    expect(calls).toEqual([])
    expect(warn).not.toHaveBeenCalled() // seven programs not there: nothing to log
  })

  it('finds an agent installed into a known folder after boot and leaves it on the PATH for chips', async () => {
    const agy = win32.join(AGY, 'agy.exe')
    const { env, probes, probe, install } = rig({ files: [] })
    // Boot: the Antigravity folder does not exist yet, so the boot repair does not add it.
    repairPath(env, () => undefined, 'win32', probes.directory)
    expect(env.Path!.toLowerCase()).not.toContain('agy')
    expect((await probe()).antigravity.installed).toBe(false)
    expect(env.Path!.toLowerCase()).not.toContain('agy')
    // Later the vendor's installer creates it; the next probe re-checks the known folders.
    install(AGY, agy)
    const row = (await probe()).antigravity
    expect(row).toMatchObject({ installed: true, login: `& "${agy}"` })
    expect(env.Path!.split(';').at(-1)).toBe(AGY)
    // The PATH the next chip launch forwards now resolves the program by the session host's own rule.
    expect(resolveExecutable('agy', HOME, env as Record<string, string>, 'win32', probes)).toBe(agy)
  })

  it('never wedges on a version probe that hangs', async () => {
    const claude = win32.join(LOCAL_BIN, 'claude.exe')
    const cursor = win32.join(LOCAL_BIN, 'cursor-agent.exe')
    const { probe } = rig({
      files: [claude, cursor],
      answer: () => new Promise<ProgramRun>(() => {}), // never answers, never exits
      limits: { version: 20, auth: 20, grace: 10 }
    })
    const started = Date.now()
    const rows = await probe()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(rows.claude).toMatchObject({ installed: true, version: null })
    expect(rows.cursor).toMatchObject({ installed: true, version: null, authed: null })
  })

  it('runs the status probe as the program plus its words, and reads the answer', async () => {
    const cursor = win32.join(LOCAL_BIN, 'cursor-agent.exe')
    const { calls, probe } = rig({
      files: [cursor],
      answer: async (_file, args) => ({
        ok: true,
        stdout: args[0] === 'status' ? '\r\nLogged in as someone\r\n' : '0.9\r\n'
      })
    })
    const row = (await probe()).cursor
    expect(row).toMatchObject({ installed: true, version: '0.9', authed: true, login: `& "${cursor}" login` })
    expect(calls).toContainEqual({ file: cursor, args: ['status'], timeout: 10_000, verbatim: false })
  })

  it('keeps sign-in unknown on a failing status probe, and a version printed with a failing exit', async () => {
    const cursor = win32.join(LOCAL_BIN, 'cursor-agent.exe')
    const { probe } = rig({ files: [cursor], answer: async () => ({ ok: false, stdout: 'v2\nlogged in' }) })
    expect((await probe()).cursor).toMatchObject({ version: 'v2', authed: null })
  })

  it('types no sign-in for a path PowerShell would expand, runs no launcher cmd.exe would expand', async () => {
    const odd = 'C:\\Tools\\$build'
    const pct = 'C:\\Tools\\100%done'
    const { calls, probe } = rig({
      files: [win32.join(odd, 'claude.exe'), win32.join(pct, 'codex.cmd')],
      dirs: [odd, pct],
      path: [odd, pct]
    })
    const rows = await probe()
    expect(rows.claude).toMatchObject({ installed: true, login: undefined })
    // cmd.exe expands %NAME% even inside a quoted launcher path. Omit the sign-in line and skip the
    // probe when the path would change.
    expect(rows.codex).toMatchObject({ launcher: win32.join(pct, 'codex.cmd'), version: null })
    expect(rows.codex.login).toBeUndefined()
    expect(calls.some((c) => c.file === COMSPEC)).toBe(false)
  })

  it('types no sign-in for a path PowerShell would read as a wildcard', async () => {
    const odd = 'C:\\Tools\\bin[1]'
    const { probe } = rig({ files: [win32.join(odd, 'claude.exe')], dirs: [odd], path: [odd] })
    const rows = await probe()
    expect(rows.claude).toMatchObject({ installed: true, login: undefined, version: 'claude.exe 1.2.3' })
  })

  it('a failing sign-in file check leaves only that sign-in unknown, and says so', async () => {
    const claude = win32.join(LOCAL_BIN, 'claude.exe')
    const kimi = win32.join(LOCAL_BIN, 'kimi.exe')
    const { probe } = rig({
      files: [claude, kimi],
      exists: (p) => {
        if (p.includes('kimi-code')) throw new Error('EACCES: permission denied')
        return false
      }
    })
    const rows = await probe()
    expect(Object.keys(rows)).toHaveLength(7)
    expect(rows.claude).toMatchObject({ installed: true, authed: false })
    // Installed stays installed; only the sign-in is unknown.
    expect(rows.kimi).toMatchObject({ installed: true, version: 'kimi.exe 1.2.3', authed: null })
    expect(rows.kimi.login).toBe(`& "${kimi}" login`)
    expect(warn.mock.calls).toEqual([['[agents] sign-in file of kimi: EACCES: permission denied']])
  })

  it('keeps the page when one family probe throws: that family reads not installed, logged', async () => {
    const families = [
      { id: 'good', title: 'Good', bin: 'good', presets: [], login: 'good' },
      // A malformed catalog entry: an invalid status pattern throws inside the probe.
      { id: 'broken', title: 'Broken', bin: 'broken', presets: [], authCmd: { cmd: 'broken status', ok: '(' } }
    ]
    const files = new Set(
      [win32.join(LOCAL_BIN, 'good.exe'), win32.join(LOCAL_BIN, 'broken.exe')].map((f) => f.toLowerCase())
    )
    const rows = await probeWindowsFamilies(families, {
      env: { Path: LOCAL_BIN },
      refreshPath: () => {},
      cwd: HOME,
      probes: { directory: () => true, executable: (p) => files.has(p.toLowerCase()) },
      run: async () => ({ ok: true, stdout: 'v1' })
    })
    expect(rows.map((r) => [r.id, r.installed])).toEqual([
      ['good', true],
      ['broken', false]
    ])
    expect(warn.mock.calls).toHaveLength(1)
    expect(warn.mock.calls[0][0]).toMatch(/^\[agents\] probe of broken: Invalid regular expression/)
  })

  it('still probes when the PATH re-check throws', async () => {
    const claude = win32.join(LOCAL_BIN, 'claude.exe')
    const { probe } = rig({
      files: [claude],
      refreshPath: () => {
        throw new Error('EPERM')
      }
    })
    expect((await probe()).claude.installed).toBe(true)
    expect(warn.mock.calls).toEqual([['[agents] PATH re-check: EPERM']])
  })

  it('treats a run that throws synchronously as a null result', async () => {
    const claude = win32.join(LOCAL_BIN, 'claude.exe')
    const cursor = win32.join(LOCAL_BIN, 'cursor-agent.exe')
    const { probe } = rig({
      files: [claude, cursor],
      answer: () => {
        throw new Error('spawn EINVAL')
      }
    })
    const rows = await probe()
    expect(rows.claude).toMatchObject({ installed: true, version: null })
    expect(rows.cursor).toMatchObject({ installed: true, version: null, authed: null })
  })

  it('shows the Kimi card without the Homebrew hint on Windows', async () => {
    const rows = await rig({ files: [] }).probe()
    expect(rows.kimi.note).toBe('signs in via the device-code flow')
    expect(rows.claude.note).toBe('type /login inside if it asks')
  })
})

describe('Claude account profiles on Windows', () => {
  it('gives the Claude row the Windows account note, and no other row', async () => {
    const { probe } = rig({ files: [win32.join(LOCAL_BIN, 'claude.exe')] })
    const rows = await probe()
    expect(rows.claude.installed).toBe(true)
    expect(rows.claude.accountProfilesNote).toBe(
      "On Windows a pane keeps the account it started with: to use another account, start a new pane from that account's chip. " +
        'Each account has its own settings.json (your theme and bypass-mode choice are copied once, when you have set ' +
        'them), and the plan and usage per account are not shown here. Panes started from this chip share one saved ' +
        'login; signing in again replaces it.'
    )
    expect(CLAUDE_PROFILES_WINDOWS_NOTE).toBe(rows.claude.accountProfilesNote)
    for (const row of Object.values(rows))
      if (row.id !== 'claude') expect(row, row.id).not.toHaveProperty('accountProfilesNote')
    expect(rows.claude).not.toHaveProperty('accountProfilesUnavailable')
  })
})

describe('windowsRoute', () => {
  const launcher = { state: 'installed' as const, path: 'C:\\npm\\codex.cmd' }
  const ALL: Probes = { directory: () => true, executable: () => true } // every interpreter file exists
  it('needs an absolute command interpreter for a launcher', () => {
    expect(windowsRoute(launcher, ['--version'], {}, ALL)).toBeNull()
    expect(windowsRoute(launcher, ['--version'], { comspec: 'cmd.exe' }, ALL)).toBeNull()
    expect(windowsRoute(launcher, ['--version'], { SystemRoot: 'C:\\Windows' }, ALL)?.file).toBe(
      'C:\\Windows\\System32\\cmd.exe'
    )
    // The interpreter must be a file on disk.
    const none: Probes = { directory: () => true, executable: () => false }
    expect(windowsRoute(launcher, ['--version'], { ComSpec: COMSPEC }, none)).toBeNull()
    expect(windowsRoute({ state: 'missing' }, ['--version'], { ComSpec: COMSPEC }, ALL)).toBeNull()
    for (const bad of ['C:\\a"b\\x.cmd', 'C:\\a!b\\x.cmd', 'C:\\a\nb\\x.cmd', 'C:\\a^b\\x.cmd'])
      expect(windowsRoute({ state: 'installed', path: bad }, ['--version'], { ComSpec: COMSPEC }, ALL)).toBeNull()
    // A launcher the finder already reported as refused is never run.
    const refused = { state: 'launcher' as const, path: 'C:\\npm\\codex.cmd', reason: 'r' }
    expect(windowsRoute(refused, ['--version'], { ComSpec: COMSPEC }, ALL)).toBeNull()
  })
  it('uses ComSpec or SystemRoot only with a drive root, never a share or a device path (decisions 5 and 1)', () => {
    for (const odd of [
      '\\\\server',
      '\\\\server\\share\\cmd.exe',
      '\\\\.\\C:\\Windows\\System32\\cmd.exe',
      '\\\\?\\C:\\cmd.exe',
      'C:cmd.exe'
    ])
      expect(windowsRoute(launcher, ['--version'], { ComSpec: odd, SystemRoot: odd }, ALL), odd).toBeNull()
    expect(windowsRoute(launcher, ['--version'], { ComSpec: '\\\\server', SYSTEMROOT: 'D:\\Win' }, ALL)?.file).toBe(
      'D:\\Win\\System32\\cmd.exe'
    )
  })
  it('gives no route for an argument that is not a plain word or --version', () => {
    const env = { ComSpec: COMSPEC }
    const native = { state: 'installed' as const, path: 'C:\\bin\\codex.exe' }
    for (const found of [launcher, native]) {
      for (const bad of [['--version & calc'], ['login', '|', 'x'], ['%OS%'], ['-v'], ['1kb'], ['']])
        expect(windowsRoute(found, bad, env, ALL), bad.join(' ')).toBeNull()
      expect(windowsRoute(found, ['auth', 'login'], env, ALL)).not.toBeNull()
      expect(windowsRoute(found, ['--version'], env, ALL)).not.toBeNull()
    }
    expect(windowsRoute(native, ['--version'], env, ALL)).toEqual({
      file: native.path,
      args: ['--version'],
      verbatim: false
    })
  })
})
