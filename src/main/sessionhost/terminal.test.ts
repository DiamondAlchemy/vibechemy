import { homedir, tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { FileEnvError } from '../../shared/sessionhost/protocol'
import { join, parse } from 'node:path'
import { EventEmitter } from 'node:events'
import type { IPty, IPtyForkOptions } from 'node-pty'
// Exercise the same command-line builder that node-pty passes to CreateProcessW.
import { argsToCommandLine } from 'node-pty/lib/windowsPtyAgent.js'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { spawnProgram, terminalEnv } from './terminal'
import { SessionHost } from './core'
import { filesystem } from './launch'

const launch = { file: './test.exe', args: [], cwd: '.', env: {}, unsetEnv: [] }
beforeEach(() => {
  vi.spyOn(filesystem, 'directory').mockReturnValue(true)
  vi.spyOn(filesystem, 'executable').mockReturnValue(true)
})
afterEach(() => vi.restoreAllMocks())

it('reads only a valid file-backed value into the native child environment', () => {
  const dir = mkdtempSync(join(tmpdir(), 'host-env-'))
  const path = join(dir, 'bearer')
  const spec = { ...launch, envFromFile: { MC_FAKE: path } }
  const native = vi.fn<typeof import('node-pty').spawn>().mockReturnValue({} as IPty)
  try {
    expect(() => spawnProgram(spec, 80, 24, process.platform, native)).toThrow(FileEnvError)
    const malformed = [
      '',
      'obvious-fake\r\n',
      ' \t',
      'two\nlines\n',
      'nul\0byte',
      'del\x7fbyte',
      'C1\u0085',
      'nbsp\u00a0',
      'em\u2003space',
      '\ufeffBOM'
    ]
    for (const invalid of malformed) {
      writeFileSync(path, invalid)
      expect(() => spawnProgram(spec, 80, 24, process.platform, native)).toThrow(
        new FileEnvError('Cannot read a nonempty file for MC_FAKE: ' + path)
      )
    }
    expect(native).not.toHaveBeenCalled()
    writeFileSync(path, 'obvious-fake-host-bearer\n')
    spawnProgram(spec, 80, 24, process.platform, native)
    const [file, args, options] = native.mock.calls[0]
    expect(options?.env?.MC_FAKE).toBe('obvious-fake-host-bearer')
    expect(JSON.stringify([file, args, spec])).not.toContain('obvious-fake-host-bearer')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['requested', 'home', 'root'])('resolves pane cwd from %s without consulting the host cwd', (mode) => {
  const native = vi.fn<typeof import('node-pty').spawn>().mockReturnValue({} as IPty)
  if (mode === 'root') vi.mocked(filesystem.directory).mockImplementation((dir) => dir !== homedir())
  const getCwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
    throw new Error('uv_cwd')
  })
  try {
    spawnProgram({ ...launch, cwd: mode === 'requested' ? 'relative' : '' }, 40, 6, process.platform, native)
  } finally {
    getCwd.mockRestore()
  }
  expect(native.mock.calls[0][2]?.cwd).toBe(
    mode === 'requested' ? join(homedir(), 'relative') : mode === 'home' ? homedir() : parse(process.execPath).root
  )
})

it('keeps a spaced Windows executable path quoted when launching without arguments', () => {
  const native = vi.fn<(file: string, args: string | string[]) => IPty>().mockReturnValue({} as IPty)
  const file = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
  spawnProgram({ ...launch, file, cwd: 'C:\\work' }, 80, 24, 'win32', native)
  expect(argsToCommandLine(...native.mock.calls[0])).toBe('"' + file + '"')
})

it.each([
  ['win32', 'natural'],
  ['win32', 'transport'],
  ['darwin', 'natural']
] as const)('disposes the %s PTY on %s exit', async (platform, kind) => {
  const emitter = new EventEmitter()
  const destroy = vi.fn()
  const child = Object.assign(emitter, {
    _agent: { inSocket: { destroy } },
    pid: process.pid,
    kill: vi.fn(() => emitter.emit('exit', { exitCode: 0 })),
    onData: vi.fn(),
    onExit: (cb: () => void) => emitter.on('exit', cb)
  })
  const native = vi.fn(() => child as unknown as IPty)
  const host = new SessionHost({ spawn: (launch, cols, rows) => spawnProgram(launch, cols, rows, platform, native) })
  try {
    await host.run({ op: 'create', name: 'one', cols: 40, rows: 6, launch })
    expect(emitter.listenerCount('error')).toBe(1)
    emitter.emit('error', Object.assign(new Error('terminal EOF'), { code: 'EIO' }))
    expect(await host.run({ op: 'census' })).toMatchObject([{ dead: false }])
    if (kind === 'natural') emitter.emit('exit', { exitCode: 7 })
    else emitter.emit('error', Object.assign(new Error('terminal disconnected'), { code: 'EPIPE' }))
    await expect
      .poll(() => host.run({ op: 'census' }))
      .toMatchObject([{ dead: true, exitCode: kind === 'natural' ? 7 : -1 }])
    await host.run({ op: 'release', name: 'one' })
    expect(native).toHaveBeenCalledOnce()
    expect(child.kill).toHaveBeenCalledTimes(platform === 'win32' ? 1 : 0)
    if (platform === 'win32' && kind === 'natural') {
      expect(destroy).toHaveBeenCalledOnce()
      expect(child.kill).toHaveBeenCalledBefore(destroy)
    } else expect(destroy).not.toHaveBeenCalled()
  } finally {
    await host.dispose()
  }
})

it('drops whole automatic replies when the POSIX input queue is full and resumes on partial drain', async () => {
  const emitter = new EventEmitter()
  const queue = [{ buffer: Buffer.alloc(4096 - 12), offset: 0 }]
  const write = vi.fn((data: string | Buffer) => queue.push({ buffer: Buffer.from(data), offset: 0 }))
  const child = Object.assign(emitter, {
    _writeStream: { _writeQueue: queue },
    pid: process.pid,
    write,
    kill: () => emitter.emit('exit', { exitCode: 0 }),
    onExit: (cb: () => void) => emitter.on('exit', cb),
    onData: (cb: (data: string) => void) => emitter.on('data', cb)
  })
  const host = new SessionHost({
    platform: 'darwin',
    spawn: (launch, cols, rows) => spawnProgram(launch, cols, rows, 'darwin', () => child as unknown as IPty)
  })
  const query = async (count: number): Promise<void> => {
    emitter.emit('data', '\x1b[6n'.repeat(count))
    await host.run({ op: 'capture', name: 'one', history: 0 })
  }
  try {
    await host.run({ op: 'create', name: 'one', cols: 40, rows: 6, launch })
    await query(3)
    expect(write.mock.calls.flat()).toEqual(['\x1b[1;1R', '\x1b[1;1R'])
    await query(1)
    expect(write).toHaveBeenCalledTimes(2)
    await host.run({ op: 'key', name: 'one', key: 'Enter' })
    expect(write).toHaveBeenLastCalledWith('\r')
    queue[0].offset += 7
    await query(2)
    expect(write.mock.calls.flat()).toEqual(['\x1b[1;1R', '\x1b[1;1R', '\r', '\x1b[1;1R'])
  } finally {
    await host.dispose()
  }
})

it('passes a prequoted Windows argument string to the native PTY', () => {
  const native = vi.fn<(file: string, args: string | string[]) => IPty>().mockReturnValue({} as IPty)
  spawnProgram({ ...launch, args: ['', 'a b', '"quoted"'] }, 80, 24, 'win32', native)
  expect(native.mock.calls[0][1]).toBe('"" "a b" "\\"quoted\\""')
})

describe('a .cmd or .bat launcher on Windows', () => {
  const CMD = 'C:\\WINDOWS\\system32\\cmd.exe'
  const npm = 'C:\\Profiles\\Test User\\AppData\\Roaming\\npm\\opencode.cmd'
  const windowsLaunch = { ...launch, file: npm, cwd: 'C:\\work' }
  const native = (): Mock<(file: string, args: string | string[]) => IPty> =>
    vi.fn<(file: string, args: string | string[]) => IPty>().mockReturnValue({} as IPty)
  /** The options spawnProgram handed the pty on its first call. */
  type WithOptions = Mock<(file: string, args: string | string[], options: IPtyForkOptions) => IPty>
  const withOptions = (): WithOptions =>
    vi.fn<(file: string, args: string | string[], options: IPtyForkOptions) => IPty>().mockReturnValue({} as IPty)
  // The interpreter is read from the host's own environment, so each test
  // sets this process's ComSpec; filesystem.executable is mocked to find every file.
  beforeEach(() => {
    vi.stubEnv('ComSpec', CMD)
    vi.stubEnv('SystemRoot', undefined)
  })
  afterEach(() => vi.unstubAllEnvs())

  it('hands node-pty the interpreter and one verbatim line: spaced path, space, parenthesis, trailing backslash', () => {
    const spawn = native()
    spawnProgram({ ...windowsLaunch, args: ['two words', 'paren(s)', 'trailing\\'] }, 80, 24, 'win32', spawn)
    expect(spawn.mock.calls[0][0]).toBe(CMD)
    expect(argsToCommandLine(...spawn.mock.calls[0])).toBe(
      `${CMD} /d /s /c ""${npm}" "two words" "paren(s)" "trailing\\\\""`
    )
  })

  it('passes no argument for an empty argument list', () => {
    const spawn = native()
    spawnProgram(windowsLaunch, 80, 24, 'win32', spawn)
    expect(argsToCommandLine(...spawn.mock.calls[0])).toBe(`${CMD} /d /s /c ""${npm}""`)
  })

  it('refuses before anything starts, with the reason in plain words', () => {
    const spawn = native()
    expect(() => spawnProgram({ ...windowsLaunch, args: ['-m', '50%'] }, 80, 24, 'win32', spawn)).toThrow(
      'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently'
    )
    vi.stubEnv('ComSpec', undefined) // this host has no interpreter
    expect(() => spawnProgram(windowsLaunch, 80, 24, 'win32', spawn)).toThrow(/no usable command interpreter/)
    expect(spawn).not.toHaveBeenCalled()
  })

  it("chooses the interpreter from the host's own environment, never from the launch's", () => {
    // A launch can neither pick the interpreter nor take it away; the pane's program still gets
    // exactly the launch's environment.
    const owns: Array<{ env: Record<string, string>; unsetEnv: string[] }> = [
      { env: { ComSpec: '\\\\attacker\\share\\evil.exe' }, unsetEnv: [] },
      { env: {}, unsetEnv: ['ComSpec', 'SystemRoot'] }
    ]
    for (const own of owns) {
      const spawn = withOptions()
      const l = { ...windowsLaunch, ...own }
      spawnProgram(l, 80, 24, 'win32', spawn)
      expect(spawn.mock.calls[0][0]).toBe(CMD)
      expect(spawn.mock.calls[0][2]?.env).toEqual(terminalEnv(l, process.env, 'win32'))
    }
    vi.stubEnv('ComSpec', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    vi.stubEnv('SystemRoot', 'C:\\WINDOWS')
    const spawn = native()
    spawnProgram(windowsLaunch, 80, 24, 'win32', spawn)
    expect(spawn.mock.calls[0][0]).toBe('C:\\WINDOWS\\System32\\cmd.exe')
  })

  it('hands cwd, env, size and terminal name to the pty exactly as for a native program', () => {
    const env = { MC_X: '1', Path: 'C:\\b' }
    const viaLauncher = withOptions()
    const direct = withOptions()
    spawnProgram({ ...windowsLaunch, env }, 100, 30, 'win32', viaLauncher)
    spawnProgram({ ...windowsLaunch, file: 'C:\\b\\opencode.exe', env }, 100, 30, 'win32', direct)
    expect(viaLauncher.mock.calls[0][2]).toEqual(direct.mock.calls[0][2])
    expect(viaLauncher.mock.calls[0][2]).toEqual({
      cwd: 'C:\\work',
      env: terminalEnv({ ...windowsLaunch, env }, process.env, 'win32'),
      cols: 100,
      rows: 30,
      name: 'xterm-256color'
    })
  })

  it.each(['darwin', 'linux'] as const)('starts a .cmd name on %s as any other program, unchanged', (platform) => {
    const spawn = native()
    spawnProgram({ ...launch, file: '/opt/tools/run.cmd', args: ['-m', '50%'], cwd: '/work' }, 80, 24, platform, spawn)
    expect(spawn.mock.calls[0].slice(0, 2)).toEqual(['/opt/tools/run.cmd', ['-m', '50%']])
  })

  it('a refused launcher fails a create the way a missing program does, and changes no session', async () => {
    const host = new SessionHost({ spawn: (l, cols, rows) => spawnProgram(l, cols, rows, 'win32', native()) })
    try {
      const bad = { ...windowsLaunch, args: ['say "hi"'] }
      await expect(host.run({ op: 'create', name: 'one', cols: 40, rows: 6, launch: bad })).rejects.toThrow(
        'Cannot start the .cmd launcher: argument 1 holds a double quote ("), which cmd.exe would read differently'
      )
      expect(await host.run({ op: 'census' })).toEqual([])
    } finally {
      await host.dispose()
    }
  })

  it('a respawn refused as a launcher keeps the old program running and its launch on record', async () => {
    const emitter = new EventEmitter()
    const child = Object.assign(emitter, {
      pid: 4242,
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(() => emitter.emit('exit', { exitCode: 0 })),
      onData: (cb: (data: string) => void) => emitter.on('data', cb),
      onExit: (cb: (event: { exitCode: number }) => void) => emitter.on('exit', cb)
    })
    const spawn = vi.fn(() => child as unknown as IPty)
    const host = new SessionHost({ spawn: (l, cols, rows) => spawnProgram(l, cols, rows, 'win32', spawn) })
    vi.spyOn(process, 'kill').mockImplementation(() => true) // the fake pid stays "alive"
    const first = { ...windowsLaunch, file: 'C:\\b\\opencode.exe' }
    try {
      await host.run({ op: 'create', name: 'one', cols: 40, rows: 6, launch: first })
      await expect(
        host.run({ op: 'respawn', name: 'one', launch: { ...windowsLaunch, args: ['-m', '50%'] } })
      ).rejects.toThrow('Cannot start the .cmd launcher: argument 2 holds a percent sign (%)')
      expect(spawn).toHaveBeenCalledOnce()
      await host.run({ op: 'input', name: 'one', base64: Buffer.from('old').toString('base64') })
      expect(child.write).toHaveBeenCalledWith(Buffer.from('old'))
      expect(await host.run({ op: 'describe', name: 'one' })).toMatchObject({ dead: false, launch: first })
    } finally {
      await host.dispose()
    }
  })

  it('starts a native program directly, as before, even beside a launcher of the same name', () => {
    vi.mocked(filesystem.executable).mockImplementation(
      (p) => p === 'C:\\b\\opencode.exe' || p === 'C:\\a\\opencode.cmd'
    )
    const spawn = native()
    spawnProgram(
      { ...windowsLaunch, file: 'opencode', args: ['-m', 'x y'], env: { Path: 'C:\\a;C:\\b' } },
      80,
      24,
      'win32',
      spawn
    )
    expect(spawn.mock.calls[0]).toEqual(['C:\\b\\opencode.exe', '"-m" "x y"', expect.anything()])
  })
})

it('keeps a known PID live when the existence probe returns EPERM', () => {
  const native = (): IPty => ({ pid: 321 }) as IPty
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('permission denied'), { code: 'EPERM' })
  })
  const program = spawnProgram(launch, 40, 6, 'darwin', native)
  expect(program.hasExited()).toBe(false)
  expect(probe).toHaveBeenCalledWith(321, 0)
})

it('can dispose an exited Windows PTY when its private input socket is absent or throws', () => {
  const destroy = vi.fn(() => {
    throw new Error('pipe already closed')
  })
  for (const fields of [{}, { _agent: { inSocket: { destroy } } }]) {
    const child = { kill: vi.fn(), ...fields }
    const program = spawnProgram(launch, 40, 6, 'win32', () => child as unknown as IPty)
    expect(() => program.dispose(true)).not.toThrow()
    expect(child.kill).toHaveBeenCalledOnce()
  }
  expect(destroy).toHaveBeenCalledOnce()
})
