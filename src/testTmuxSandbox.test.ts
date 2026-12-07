import { expect, it } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  createTmuxTestSandbox,
  pointTempDirsAt,
  socketsUnder,
  TEMP_ENV_NAMES,
  testTempBase,
  transientRemoval,
  type WalkFs
} from './testTmuxSandbox'
const pexec = promisify(execFile)

// Needs real tmux sockets.
it.skipIf(process.platform === 'win32')('removes live and stale owned sockets while leaving another sandbox server alive', async () => {
  const owned = createTmuxTestSandbox()
  const foreign = createTmuxTestSandbox()
  const tmux = (root: string, socket: string, ...args: string[]): ReturnType<typeof pexec> =>
    pexec('tmux', ['-L', socket, ...args], { env: { ...process.env, TMUX_TMPDIR: root } })
  try {
    await tmux(owned.root, 'live', 'new-session', '-d', '-s', 'owned', 'sleep 120')
    await tmux(owned.root, 'stale', 'new-session', '-d', '-s', 'stale', 'sleep 120')
    await tmux(owned.root, 'stale', 'kill-server')
    await tmux(foreign.root, 'unrelated', 'new-session', '-d', '-s', 'foreign', 'sleep 120')
    await owned.dispose()
    expect(existsSync(owned.root)).toBe(false)
    await expect(tmux(foreign.root, 'unrelated', 'has-session', '-t', 'foreign')).resolves.toBeDefined()
    expect(existsSync(foreign.root)).toBe(true)
    await owned.dispose() // idempotent, never broadens ownership
  } finally {
    await owned.dispose()
    await foreign.dispose()
  }
})

it('creates an empty temp root inside the run folder and removes both with what tests left there', async () => {
  const sandbox = createTmuxTestSandbox()
  try {
    expect(sandbox.tempRoot).toBe(join(sandbox.root, 'tmp'))
    expect(statSync(sandbox.tempRoot).isDirectory()).toBe(true)
    expect(readdirSync(sandbox.tempRoot)).toEqual([])
    // Never longer than the macOS per-user TMPDIR tests had before (49 characters with its slash).
    if (process.platform !== 'win32') expect(realpathSync(sandbox.tempRoot).length).toBeLessThanOrEqual(48)
    mkdirSync(join(sandbox.tempRoot, 'mc-left', 'deep'), { recursive: true })
    writeFileSync(join(sandbox.tempRoot, 'mc-left', 'deep', 'file.txt'), 'left behind')
    await sandbox.dispose()
    expect(existsSync(sandbox.root)).toBe(false)
  } finally {
    await sandbox.dispose()
  }
})

it('points the three temp names at a folder and puts each back as it was', () => {
  const saved = TEMP_ENV_NAMES.map((name) => process.env[name])
  const dir = join(tmpdir(), 'pointed')
  try {
    delete process.env.TMP // a name that was absent must be absent again after the undo
    const undo = pointTempDirsAt(dir)
    expect(tmpdir()).toBe(dir)
    for (const name of TEMP_ENV_NAMES) expect(process.env[name]).toBe(dir)
    undo()
    expect(process.env.TMP).toBeUndefined()
    expect('TMP' in process.env).toBe(false)
    expect(process.env.TMPDIR).toBe(saved[0])
    expect(process.env.TEMP).toBe(saved[2])
  } finally {
    TEMP_ENV_NAMES.forEach((name, index) => {
      const value = saved[index]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    })
  }
})

// Unix sockets in the file system; Windows has no tmux, and its walk finds no sockets.
it.skipIf(process.platform === 'win32')('never enters, probes or kills anything under the temp root', async () => {
  const sandbox = createTmuxTestSandbox()
  let connections = 0
  const server = createServer((socket) => {
    connections++
    socket.destroy()
  })
  try {
    const nested = join(sandbox.tempRoot, 'mc-left', 'deep')
    mkdirSync(nested, { recursive: true })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(join(nested, 'not-tmux.sock'), resolve)
    })
    await sandbox.dispose()
    expect(connections).toBe(0)
    expect(server.listening).toBe(true)
    expect(existsSync(sandbox.root)).toBe(false)
  } finally {
    server.close()
    await sandbox.dispose()
  }
})

// A folder whose mode forbids unlinking its file; root can unlink anything.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'reports a removal that fails in exactly one line and does not throw',
  async () => {
    const lines: string[] = []
    const sandbox = createTmuxTestSandbox({ report: (line) => lines.push(line) })
    const locked = join(sandbox.tempRoot, 'mc-locked')
    try {
      mkdirSync(locked)
      writeFileSync(join(locked, 'kept.txt'), 'kept')
      chmodSync(locked, 0o500)
      await expect(sandbox.dispose()).resolves.toBeUndefined()
      expect(lines).toEqual([`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root} EACCES`])
      expect(existsSync(join(locked, 'kept.txt'))).toBe(true)
      await sandbox.dispose()
      expect(lines).toHaveLength(1)
    } finally {
      if (existsSync(locked)) chmodSync(locked, 0o700)
      rmSync(sandbox.root, { recursive: true, force: true })
    }
  }
)

// Windows: a process whose working folder is inside the root outlived the run.
it.runIf(process.platform === 'win32')(
  'reports a removal that fails in exactly one line and does not throw (Windows, a folder in use)',
  async () => {
    const lines: string[] = []
    const sandbox = createTmuxTestSandbox({ report: (line) => lines.push(line) })
    const busy = join(sandbox.tempRoot, 'mc-busy')
    mkdirSync(busy)
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: busy,
      stdio: 'ignore',
      windowsHide: true
    })
    const exited = new Promise((resolve) => {
      child.once('exit', resolve)
      child.once('error', resolve)
    })
    try {
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      await expect(sandbox.dispose()).resolves.toBeUndefined()
      expect(lines).toHaveLength(1)
      const [line] = lines
      const gap = line.lastIndexOf(' ')
      expect(line.slice(0, gap)).toBe(`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root}`)
      expect(line.slice(gap + 1)).toMatch(/^E[A-Z]+$/)
      expect(existsSync(busy)).toBe(true)
      await sandbox.dispose()
      expect(lines).toHaveLength(1)
    } finally {
      child.kill()
      await exited
      await rm(sandbox.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
  },
  15_000
)

/** A non-tmux socket server; onConnection decides what happens to each client. */
async function listenAt(path: string, onConnection: (server: Server) => void): Promise<Server> {
  const server = createServer((socket) => {
    socket.destroy()
    onConnection(server)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, resolve)
  })
  return server
}
const failing = (code: string): Error => Object.assign(new Error(code), { code })
// Folder modes do not stop Windows or the root user from reading or unlinking.
const modesCannotLock = process.platform === 'win32' || process.getuid?.() === 0

it('skips an entry that vanishes during the walk, never reads the temp root, and lets other errors through', () => {
  const root = join('/', 'run')
  const skip = join(root, 'tmp')
  const read: string[] = []
  const tree: Record<string, string[]> = {
    [root]: ['gone-before-lstat', 'gone-before-readdir', 'tmux-501', 'tmp'],
    [join(root, 'tmux-501')]: ['default']
  }
  const kinds: Record<string, 'dir' | 'socket'> = {
    [join(root, 'gone-before-readdir')]: 'dir',
    [join(root, 'tmux-501')]: 'dir',
    [join(root, 'tmux-501', 'default')]: 'socket',
    [skip]: 'dir'
  }
  const fs: WalkFs = {
    readdirSync: (dir) => {
      read.push(dir)
      if (!tree[dir]) throw failing('ENOENT')
      return tree[dir]
    },
    lstatSync: (path) => {
      const kind = kinds[path]
      if (!kind) throw failing('ENOENT')
      return { isDirectory: () => kind === 'dir', isSocket: () => kind === 'socket' }
    }
  }
  expect(socketsUnder(root, skip, fs)).toEqual([join(root, 'tmux-501', 'default')])
  expect(read).not.toContain(skip)
  const denied: WalkFs = {
    ...fs,
    lstatSync: () => {
      throw failing('EACCES')
    }
  }
  expect(() => socketsUnder(root, skip, denied)).toThrow('EACCES')
})

// Unix sockets in the file system: POSIX only.
it.skipIf(process.platform === 'win32')(
  'treats a server that stopped between the probe and kill-server as stopped',
  async () => {
    const lines: string[] = []
    const sandbox = createTmuxTestSandbox({ report: (line) => lines.push(line) })
    mkdirSync(join(sandbox.root, 'tmux-test'))
    // Accepts the probe, then stops for good before kill-server reaches it.
    const server = await listenAt(join(sandbox.root, 'tmux-test', 'gone'), (self) => self.close())
    try {
      await expect(sandbox.dispose()).resolves.toBeUndefined()
      expect(lines).toEqual([])
      expect(existsSync(sandbox.root)).toBe(false)
    } finally {
      server.close()
      rmSync(sandbox.root, { recursive: true, force: true })
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'keeps the folder with one line and lets the error through when an owned server will not stop',
  async () => {
    const lines: string[] = []
    const sandbox = createTmuxTestSandbox({ report: (line) => lines.push(line) })
    mkdirSync(join(sandbox.root, 'tmux-test'))
    // Never a tmux server: kill-server cannot stop it, and it keeps accepting.
    const server = await listenAt(join(sandbox.root, 'tmux-test', 'stubborn'), () => {})
    try {
      await expect(sandbox.dispose()).rejects.toThrow(/Owned tmux server did not stop/)
      expect(lines).toEqual([`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root} TMUX_SERVER_DID_NOT_STOP`])
      expect(existsSync(sandbox.tempRoot)).toBe(true)
      await expect(sandbox.dispose()).rejects.toThrow(/Owned tmux server did not stop/)
      expect(lines).toHaveLength(1)
    } finally {
      server.close()
      rmSync(sandbox.root, { recursive: true, force: true })
    }
  }
)

it.skipIf(modesCannotLock)('keeps the folder with one line when the walk meets an unknown error', async () => {
  const lines: string[] = []
  const sandbox = createTmuxTestSandbox({ report: (line) => lines.push(line) })
  const closed = join(sandbox.root, 'unreadable')
  try {
    mkdirSync(closed)
    chmodSync(closed, 0o000)
    await expect(sandbox.dispose()).rejects.toThrow(/EACCES/)
    expect(lines).toEqual([`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root} TEARDOWN_ERROR`])
    expect(existsSync(sandbox.tempRoot)).toBe(true)
  } finally {
    if (existsSync(closed)) chmodSync(closed, 0o700)
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

it('gives overlapping and later dispose calls one shared teardown: one removal, one line', async () => {
  const lines: string[] = []
  let removals = 0
  const sandbox = createTmuxTestSandbox({
    report: (line) => lines.push(line),
    remove: async () => {
      removals++
      throw failing('EIO') // transient nowhere, so it fails at once
    }
  })
  try {
    const first = sandbox.dispose()
    const second = sandbox.dispose()
    expect(second).toBe(first)
    await Promise.all([first, second])
    await sandbox.dispose()
    expect(removals).toBe(1)
    expect(lines).toEqual([`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root} EIO`])
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

it('leaves no folder and prints nothing when a removal fails at first and then succeeds within the retries', async () => {
  const lines: string[] = []
  let attempts = 0
  const sandbox = createTmuxTestSandbox({
    report: (line) => lines.push(line),
    remove: async (path) => {
      attempts++
      if (attempts <= 2) throw failing('EBUSY')
      await rm(path, { recursive: true, force: true })
    }
  })
  try {
    await sandbox.dispose()
    expect(attempts).toBe(3)
    expect(lines).toEqual([])
    expect(existsSync(sandbox.root)).toBe(false)
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

it('retries a transient failure five times, then prints its code once', async () => {
  const lines: string[] = []
  let attempts = 0
  const sandbox = createTmuxTestSandbox({
    report: (line) => lines.push(line),
    remove: async () => {
      attempts++
      throw failing('EBUSY')
    }
  })
  try {
    await expect(sandbox.dispose()).resolves.toBeUndefined()
    expect(attempts).toBe(6)
    expect(lines).toEqual([`TEST_TEMP_ROOT_NOT_REMOVED ${sandbox.root} EBUSY`])
    expect(existsSync(sandbox.tempRoot)).toBe(true)
  } finally {
    rmSync(sandbox.root, { recursive: true, force: true })
  }
})

it('retries EACCES only on Windows, and the codes Node itself retries everywhere', () => {
  for (const code of ['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']) {
    expect(transientRemoval(code, 'darwin')).toBe(true)
    expect(transientRemoval(code, 'win32')).toBe(true)
  }
  expect(transientRemoval('EACCES', 'win32')).toBe(true)
  expect(transientRemoval('EACCES', 'darwin')).toBe(false)
  expect(transientRemoval('EACCES', 'linux')).toBe(false)
  expect(transientRemoval('EIO', 'win32')).toBe(false)
  expect(transientRemoval('UNKNOWN', 'darwin')).toBe(false)
})

it('roots a run in /tmp away from Windows, whatever the temp variables say', () => {
  const never = (): string => {
    throw new Error('the temp folder must not be resolved away from Windows')
  }
  expect(testTempBase('darwin', '/var/folders/zz/T', never)).toBe('/tmp')
  expect(testTempBase('linux', '/home/someone/tmp', never)).toBe('/tmp')
})

it('roots a Windows run in the long name of a temp folder given in its short 8.3 form', () => {
  const asked: string[] = []
  const base = testTempBase('win32', 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp', (path) => {
    asked.push(path)
    return 'C:\\Users\\runneradmin\\AppData\\Local\\Temp'
  })
  expect(asked).toEqual(['C:\\Users\\RUNNER~1\\AppData\\Local\\Temp'])
  expect(base).toBe('C:\\Users\\runneradmin\\AppData\\Local\\Temp')
})

// The code under test resolves folders to their long names; a run folder spelled any other way fails it.
it.runIf(process.platform === 'win32')('makes a Windows run folder spelled the way the system resolves it', async () => {
  const sandbox = createTmuxTestSandbox()
  try {
    expect(sandbox.root).toBe(realpathSync.native(sandbox.root))
    expect(sandbox.tempRoot).toBe(realpathSync.native(sandbox.tempRoot))
  } finally {
    await sandbox.dispose()
  }
})
