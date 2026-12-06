import { execFile } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const pexec = promisify(execFile)
function accepting(path: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      socket.destroy()
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(false)
      else reject(error)
    })
    socket.setTimeout(1000, () => {
      socket.destroy()
      reject(new Error(`Timed out verifying owned tmux socket ${path}`))
    })
  })
}

/** The names os.tmpdir() reads: TMPDIR, then TMP and TEMP on POSIX; TEMP, then TMP on Windows. */
export const TEMP_ENV_NAMES = ['TMPDIR', 'TMP', 'TEMP'] as const

/**
 * Points os.tmpdir() of this process, and of every process it starts from now on, at dir.
 * Returns the undo, which puts back each name as it was (absent names are removed again).
 */
export function pointTempDirsAt(dir: string): () => void {
  const before = TEMP_ENV_NAMES.map((name) => [name, process.env[name]] as const)
  for (const name of TEMP_ENV_NAMES) process.env[name] = dir
  return () => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

// Node's rm retries these itself; this loop does the retrying so that one rule covers both platforms.
const RM_TRANSIENT = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ENOTEMPTY', 'EPERM'])
const REMOVE_RETRIES = 5 // linear backoff, 100 ms more each time: about 1.5 s in all

/**
 * True for a removal error worth another try. On Windows EACCES is also transient (a scanner or a process
 * letting go of a handle); on POSIX it is a mode that will not change, so it fails at once.
 */
export function transientRemoval(code: string, platform: NodeJS.Platform = process.platform): boolean {
  return RM_TRANSIENT.has(code) || (platform === 'win32' && code === 'EACCES')
}

const removeTree = (path: string): Promise<void> => rm(path, { recursive: true, force: true })

/**
 * Retries briefly, never throws; returns the error code when the folder could not be removed.
 * Vitest 4.1.8 runs the global teardown before it waits for the forks to exit, so on Windows a fork that is
 * slow to let go of a file in here can still cost the folder; the TEST_TEMP_ROOT_NOT_REMOVED line names it.
 */
async function removeOwned(path: string, remove: (path: string) => Promise<void>): Promise<string | undefined> {
  for (let attempt = 0; ; attempt++) {
    try {
      await remove(path)
      return undefined
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
      if (attempt >= REMOVE_RETRIES || !transientRemoval(code)) return code
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
    }
  }
}

/** The two calls the socket walk makes; injected by tests to make an entry vanish mid-walk. */
export interface WalkFs {
  readdirSync: (dir: string) => string[]
  lstatSync: (path: string) => { isDirectory: () => boolean; isSocket: () => boolean }
}
const realFs: WalkFs = { readdirSync: (dir) => readdirSync(dir), lstatSync: (path) => lstatSync(path) }
const vanished = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT'

/**
 * Every socket under root, never entering skip (tests leave their own sockets and thousands of folders
 * there: never entered, probed or killed). An entry that disappears during the walk is skipped.
 */
export function socketsUnder(root: string, skip: string, fs: WalkFs = realFs): string[] {
  const sockets: string[] = []
  const visit = (dir: string): void => {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch (error) {
      if (vanished(error)) return
      throw error
    }
    for (const name of names) {
      const path = join(dir, name)
      if (path === skip) continue
      let stat: ReturnType<WalkFs['lstatSync']>
      try {
        stat = fs.lstatSync(path)
      } catch (error) {
        if (vanished(error)) continue
        throw error
      }
      if (stat.isDirectory()) visit(path)
      else if (stat.isSocket()) sockets.push(path)
    }
  }
  visit(root)
  return sockets
}

/** An owned server still accepts after the stop: the folder is kept, because it may need what is in there. */
class OwnedServerRunning extends Error {}

async function stopOwnedServers(sockets: string[]): Promise<void> {
  for (const socket of sockets) {
    if (!(await accepting(socket))) continue
    try {
      await pexec('tmux', ['-S', socket, 'kill-server'])
    } catch (error) {
      // It may have stopped between the probe and kill-server: a socket that no longer accepts is stopped.
      if (await accepting(socket)) {
        throw new OwnedServerRunning(`Owned tmux server did not stop: ${socket}`, { cause: error })
      }
      continue
    }
    const deadline = Date.now() + 2000
    while (await accepting(socket)) {
      if (Date.now() >= deadline) throw new OwnedServerRunning(`Owned tmux server did not terminate: ${socket}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
}

export interface TmuxTestSandboxOptions {
  /** Where the one line goes; console.warn (stderr) by default. */
  report?: (line: string) => void
  /** Removes a folder and everything in it; injected by tests to make a removal fail. */
  remove?: (path: string) => Promise<void>
}

export interface TmuxTestSandbox {
  /** The run folder, handed to tmux as TMUX_TMPDIR; tmux makes its tmux-<uid> socket folder here. */
  root: string
  /** The run's TMPDIR, TMP and TEMP: the folder named tmp inside root. The socket walk never enters it. */
  tempRoot: string
  /** Stops the owned tmux servers, then removes root with the temp root in it. Every call shares one teardown. */
  dispose: () => Promise<void>
}

/**
 * Where a run folder is made. Windows hands out %TEMP% as it was written, and for an account whose name is
 * longer than eight characters that is the short 8.3 form (C:\Users\RUNNER~1\...). The code under test
 * resolves folders to their long names, so a run rooted in the short form would compare two spellings of
 * one folder. The native call returns the long form; the plain one does not expand short names.
 */
export function testTempBase(
  platform: NodeJS.Platform = process.platform,
  temp: string = tmpdir(),
  resolve: (path: string) => string = realpathSync.native
): string {
  // macOS sockaddr_un paths are short; its per-user TMPDIR is too long for UUID socket names.
  return platform === 'win32' ? resolve(temp) : '/tmp'
}

/** Ownership is the freshly allocated directory captured by this closure, never a name prefix. */
export function createTmuxTestSandbox(options: TmuxTestSandboxOptions = {}): TmuxTestSandbox {
  const report = options.report ?? ((line: string) => console.warn(line))
  const remove = options.remove ?? removeTree
  const root = mkdtempSync(join(testTempBase(), 'mct-'))
  // Inside root, so one run leaves at most one folder; shorter than the macOS per-user TMPDIR.
  const tempRoot = join(root, 'tmp')
  mkdirSync(tempRoot)
  // Each line names root, the run folder (the parent of the temp root): that is the one folder to remove.
  const notRemoved = (reason: string): void => report(`TEST_TEMP_ROOT_NOT_REMOVED ${root} ${reason}`)
  const teardown = async (): Promise<void> => {
    try {
      await stopOwnedServers(socketsUnder(root, tempRoot))
    } catch (error) {
      // Kept: an owned server may still need a file in here. Never silent, and the error still goes through.
      notRemoved(error instanceof OwnedServerRunning ? 'TMUX_SERVER_DID_NOT_STOP' : 'TEARDOWN_ERROR')
      throw error
    }
    // Every owned socket was verified nonaccepting. A failed removal is reported and never throws: the test
    // result stays what the tests decided.
    const code = await removeOwned(root, remove)
    if (code) notRemoved(code)
  }
  // Overlapping and later calls share this one teardown: never two removals, never two lines.
  let running: Promise<void> | undefined
  return {
    root,
    tempRoot,
    dispose: () => (running ??= teardown())
  }
}
