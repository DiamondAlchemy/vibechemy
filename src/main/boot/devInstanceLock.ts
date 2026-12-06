/**
 * One lock shared by every development instance, of either backend flavour and on any port.
 * Dev on tmux and dev on the session host have separate userData folders, so Electron's
 * single-instance lock no longer keeps them apart, yet they share the home-relative client
 * configs (orchestrator and Grok) that boot writes before the control plane listens. The
 * lock is taken before the first of those writers and held until the process exits.
 *
 * Every form of the lock is released by the operating system when the holder dies, and none
 * leaves anything another instance must delete or rename (which is where reclaim races live):
 * - macOS: a kernel file lock taken atomically at open (O_EXLOCK). The file stays; only the lock
 *   on it matters. The holder writes its flavour and pid into it for the refusal dialog.
 * - Linux: an abstract-namespace unix socket (no file).
 * - Windows: a named pipe (no file).
 * The two socket forms answer each connection with the holder's flavour and pid.
 * Packaged production never reaches this module.
 *
 * Known and accepted: on macOS the lock lives on the file's inode, not its path. Replacing the
 * file while an instance runs (a restore from backup, a sync tool) leaves the running holder
 * locking the old inode while the next start locks the new one, so both run. Guarding against
 * that would mean checking or replacing the path, which brings back the rename and delete races
 * this design removes; it needs an outside actor to swap a dotfile mid-run, and it ends when the
 * old holder exits.
 *
 * Also accepted: a development build from before the lock, started within the same instant as a
 * current one, is not excluded; development instances of different builds are one at a time by
 * convention.
 */
import { createServer, connect, type Server } from 'node:net'
import { closeSync, constants, ftruncateSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import type { SessionBackendKind } from '../sessions/selectBackend'

export interface DevInstanceOwner {
  backend: SessionBackendKind
  pid: number
}

export type DevLockResult =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; reason: 'held'; owner: DevInstanceOwner | null }
  | { ok: false; reason: 'error'; error: string; code?: string; path?: string }

export interface DevLockUser {
  home: string
  uid: number
  username: string
  /** Windows account domain (USERDOMAIN); keys the pipe name together with the user name. */
  domain?: string
}

/** BSD open(2) flags Node does not export: take an exclusive flock atomically, fail instead of waiting. */
const O_EXLOCK = 0x20
const O_NONBLOCK = 0x4
const PROBE_MS = 1000

function currentUser(): DevLockUser {
  const info = userInfo()
  return { home: homedir(), uid: info.uid, username: info.username, domain: process.env.USERDOMAIN ?? '' }
}

export function devInstanceLockAddress(platform: NodeJS.Platform, user: DevLockUser = currentUser()): string {
  if (platform === 'win32') {
    const account = createHash('sha256')
      .update(`${user.domain ?? ''}\\${user.username}`)
      .digest('hex')
    return `\\\\.\\pipe\\vibechemy-dev-instance-${account.slice(0, 32)}`
  }
  if (platform === 'darwin') return `${user.home}/.vibechemy/dev-instance.lock`
  return `\0vibechemy-dev-instance-${user.uid}`
}

function parseOwner(raw: string): DevInstanceOwner | null {
  try {
    const value = JSON.parse(raw) as Partial<DevInstanceOwner>
    if ((value.backend === 'tmux' || value.backend === 'host') && Number.isInteger(value.pid) && value.pid! > 0) {
      return { backend: value.backend, pid: value.pid! }
    }
  } catch {
    /* an unreadable record leaves the holder unidentified */
  }
  return null
}

function acquireFileLock(address: string, greeting: string): DevLockResult {
  mkdirSync(dirname(address), { recursive: true })
  let fd: number
  try {
    fd = openSync(address, constants.O_RDWR | constants.O_CREAT | O_EXLOCK | O_NONBLOCK, 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
    let owner: DevInstanceOwner | null = null
    try {
      owner = parseOwner(readFileSync(address, 'utf8'))
    } catch {
      /* the holder is identified only when its record is readable */
    }
    return { ok: false, reason: 'held', owner }
  }
  ftruncateSync(fd, 0)
  writeSync(fd, greeting, 0)
  let open = true
  return {
    ok: true,
    release: async () => {
      if (open) closeSync(fd)
      open = false
    }
  }
}

/** Held unless the address refuses or is absent; anything uncertain counts as held. */
function probeSocket(address: string): Promise<{ live: boolean; owner: DevInstanceOwner | null }> {
  return new Promise((resolve) => {
    let connected = false
    let data = ''
    const socket = connect(address)
    const finish = (live: boolean): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve({ live, owner: live && connected ? parseOwner(data) : null })
    }
    const timer = setTimeout(() => finish(true), PROBE_MS)
    socket.setEncoding('utf8')
    socket.on('connect', () => (connected = true))
    socket.on('data', (chunk: string) => (data += chunk))
    socket.on('end', () => finish(true))
    socket.on('error', (error: NodeJS.ErrnoException) =>
      finish(connected || (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'))
    )
  })
}

function listen(server: Server, address: string): Promise<NodeJS.ErrnoException | null> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException): void => resolve(error)
    server.once('error', onError)
    server.listen(address, () => {
      server.off('error', onError)
      resolve(null)
    })
  })
}

async function acquireSocketLock(address: string, greeting: string): Promise<DevLockResult> {
  const server = createServer((socket) => socket.end(greeting))
  const error = await listen(server, address)
  if (error) {
    if (error.code !== 'EADDRINUSE') throw error
    return { ok: false, reason: 'held', owner: (await probeSocket(address)).owner }
  }
  server.unref()
  return { ok: true, release: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

export async function acquireDevInstanceLock(options: {
  address: string
  backend: SessionBackendKind
  platform?: NodeJS.Platform
}): Promise<DevLockResult> {
  const platform = options.platform ?? process.platform
  const greeting = JSON.stringify({ backend: options.backend, pid: process.pid })
  try {
    if (platform === 'darwin') return acquireFileLock(options.address, greeting)
    return await acquireSocketLock(options.address, greeting)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      ok: false,
      reason: 'error',
      error: error instanceof Error ? error.message : String(error),
      ...(code ? { code } : {}),
      path: options.address
    }
  }
}

export interface DevInstanceRefusal {
  title: string
  message: string
}

export function devInstanceRefusal(
  result: Exclude<DevLockResult, { ok: true }>,
  platform: NodeJS.Platform
): DevInstanceRefusal {
  if (result.reason === 'error' && platform === 'darwin' && (result.code === 'EACCES' || result.code === 'EPERM')) {
    return {
      title: 'Vibechemy dev could not start',
      message:
        `Vibechemy could not open its development instance lock at ${result.path}: permission denied.\n\n` +
        'It needs read and write permission on that file for your user. To restore it:\n' +
        `  chmod u+rw '${result.path}'\n\n` +
        'Then relaunch.\n\nNothing was written.'
    }
  }
  if (result.reason === 'error') {
    return {
      title: 'Vibechemy dev could not start',
      message:
        `Vibechemy could not take the development instance lock.\n\n${result.error}\n\n` +
        'Relaunch Vibechemy to retry.\n\nNothing was written.'
    }
  }
  const owner = result.owner
  const flavour = !owner
    ? null
    : platform === 'win32'
      ? 'the dev app'
      : owner.backend === 'host'
        ? 'the dev app on the session host (MC_SESSION_BACKEND=host)'
        : 'the dev app on tmux (npm run dev)'
  const who = owner
    ? `Another Vibechemy development instance is already running: ${flavour}, pid ${owner.pid}.`
    : 'Another Vibechemy development instance appears to be running.'
  return {
    title: 'Vibechemy dev is already running',
    message:
      `${who}\n\nOnly one development instance can run at a time, whichever backend it uses. ` +
      'Quit the other one, then relaunch.\n\nNothing was written.'
  }
}
