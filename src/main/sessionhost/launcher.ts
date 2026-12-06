/**
 * Find an already-running Vibechemy session host or start a detached one
 * that outlives the Electron app (matching tmux's durability across app restarts).
 *
 * State file (`<userData>/session-host.json`) records `{ socket, tokenFile, pid, startedAt }`.
 * Both files are owner-only. The state file is flushed and atomically replaced.
 *
 * Durability rules:
 * - One find-start-publish critical section runs at a time per `userDataDir` via a
 *   kernel lock on the host folder identity; state is always re-read after acquiring the lock.
 * - Damaged records are preserved. A whole generation with an unusable credential is
 *   preserved unless the endpoint is absent and the PID is gone or positively unrelated. Never follow a token symlink.
 * - A listener that completes the mutual HMAC proof with our token under another pid or
 *   start time holds our sessions: adopt it and rewrite the state file.
 * - Retry ambiguous handshake failures. A missing or refusing endpoint is definitive:
 *   give a verified host time to finish exiting, then preserve it only if it still owns the PID.
 *   Persist the set-aside decision before moving the previous record or its credential.
 */
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { allocateArchiveStem, generationArchives } from './archiveStem'
import { hostWorkingDirectory } from './launch'
import { checkSocketPath, listenSocket } from './socket'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  unlinkSync,
  realpathSync,
  writeSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DEFAULT_SCROLLBACK, type HostInfo } from '@shared/sessionhost/protocol'
import { startWindowsHost } from './windowsHost'
import { hostGenerationId, inspectRecordedHost, type ProcessIdentity } from './processIdentity'
import {
  HOST_STATE_FILE,
  MAX_STATE_BYTES,
  hostFolderIdentity,
  readPrivateBytes,
  readBoundedBytesIfPresent,
  withReadBackoff,
  writeHostState,
  hostWriteFailure,
  flushPublishedFile,
  writeHostCredential,
  flushHostDirectory
} from './hostRecord'
import { SessionClient } from './client'
import { HOST_TOKEN_BYTES, readValidatedToken } from './hostCredential'
import { commitRestore, restoreSource, resumeRestore } from './generationRestore'
import { GenerationEligibility } from './generationEligibility'
import { committedFreshPending, SessionHostRefusal } from './hostRefusal'

export { SessionHostRefusal, type SessionHostRefusalCode } from './hostRefusal'

export { HOST_STATE_FILE } from './hostRecord'
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000
export const DEFAULT_REUSE_TIMEOUT_MS = 30_000
const DEFAULT_REUSE_CONNECT_TIMEOUT_MS = 5_000
const DEFAULT_BROKER_TIMEOUT_MS = 45_000
const DEFAULT_LOCK_TIMEOUT_MS = 45_000
const HOST_EXIT_GRACE_MS = 2_000
const POLL_INTERVAL_MS = 50

// Limit simultaneous sockets, while checking every generation in the directory.
const DISCOVERY_CONCURRENCY = 32
const MAX_STDERR_BYTES = 4 * 1024

export interface HostState {
  socket: string
  tokenFile: string
  pid: number
  startedAt: number
}

export interface LauncherClient {
  request?(command: { op: 'census' }, budgetMs: number): Promise<unknown>
  cancelPublication?(): Promise<void>
  acknowledgePublication(): Promise<void>
  readonly hostInfo: HostInfo
  close(): void
}

export type LauncherConnect<C extends LauncherClient = SessionClient> = (
  path: string,
  token: string,
  timeoutMs?: number
) => Promise<C>

export interface LauncherChild {
  pid?: number
  isExited?: () => boolean
  unref?: () => void
  once?(event: 'error', listener: (err: Error) => void): unknown
  once?(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
  off?(event: 'error', listener: (err: Error) => void): unknown
  off?(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown
}
export type LauncherSpawn = (command: string, args: string[], options: SpawnOptions) => LauncherChild

export interface FindOrStartHostOptions<C extends LauncherClient = SessionClient> {
  /** App userData directory where `session-host.json`, token files, and host logs live. */
  userDataDir: string
  /** Quarantine starts fresh. Restore proves the requested generation and makes it active. */
  recovery?: 'quarantine' | { restore: string } | { abandonRestore: string }
  /** Identity shown to the operator. A different generation gets a new evaluation under the lock. */
  expectedRecovery?: string
  /** Directory containing the built `sessionhost.js` entry (defaults to `__dirname`). */
  mainDir?: string
  /** Explicit path to the built session host entry script (overrides `resolveHostEntryPath`). */
  entryPath?: string
  /** Executable used to run the host with `ELECTRON_RUN_AS_NODE=1` (defaults to `process.execPath`). */
  execPath?: string
  /** Scrollback rows passed via `--scrollback` (defaults to `DEFAULT_SCROLLBACK`). */
  scrollback?: number
  /** Max time to wait for a freshly started host to complete its handshake (default 10s). */
  startupTimeoutMs?: number
  /** Separate budget for cold Windows PowerShell and WMI startup. */
  brokerTimeoutMs?: number
  /** Lifetime of a fresh host awaiting acknowledgement. */
  publicationTimeoutMs?: number
  /** Max total time to retry reusing a possibly-alive host before failing (default 30s). */
  reuseTimeoutMs?: number
  /** Per-attempt handshake budget while probing a recorded host (default 5s). */
  reuseConnectTimeoutMs?: number
  /** Max time to wait for the per-userData launcher lock (default 45s). */
  lockTimeoutMs?: number
  /** Target platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform
  /** Base environment passed to the spawned host (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv
  /** Injectable connect function (defaults to `SessionClient.connect`). */
  connect?: LauncherConnect<C>
  /** Injectable spawn function (defaults to `node:child_process.spawn`). */
  spawn?: LauncherSpawn
  /** Injectable process-liveness check (defaults to `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean
  inspectProcess?: (state: HostState) => Promise<ProcessIdentity>
  /** Monotonic elapsed time for startup, reuse and lock deadlines. */
  now?: () => number
  /** Injectable sleep (defaults to unref'd `setTimeout`). */
  sleep?: (ms: number) => Promise<void>
  /** Injectable random hex generator for socket and token names. */
  randomHex?: (bytes: number) => string
}

export interface FindOrStartHostResult<C extends LauncherClient = SessionClient> {
  client: C
  state: HostState
  reused: boolean
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path)
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Resolve the built `sessionhost.js` entry emitted alongside `out/main/index.js` by
 * `electron.vite.config.ts`. Works in both dev (`out/main/sessionhost.js`) and packaged
 * builds (`app.asar/out/main/sessionhost.js`), including when this module is placed in a
 * shared `out/main/chunks/` bundle.
 */
export function resolveHostEntryPath(mainDir: string = __dirname): string {
  const direct = join(mainDir, 'sessionhost.js')
  if (existsSync(direct)) return direct
  const parent = join(mainDir, '..', 'sessionhost.js')
  if (existsSync(parent)) return parent
  return direct
}

interface RecordedGeneration {
  id: string
  state: HostState
}
function parseHostState(raw: string, hostDir: string): RecordedGeneration | 'damaged' {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return 'damaged'
  }
  if (!parsed || typeof parsed !== 'object') return 'damaged'
  const record = parsed as Record<string, unknown>
  if (
    typeof record.socket !== 'string' ||
    record.socket.length === 0 ||
    typeof record.tokenFile !== 'string' ||
    record.tokenFile.length === 0 ||
    typeof record.pid !== 'number' ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.startedAt !== 'number' ||
    !Number.isSafeInteger(record.startedAt) ||
    record.startedAt < 0
  ) {
    return 'damaged'
  }
  const id = hostGenerationId(record.socket)
  if (!id) return 'damaged'
  const tokenFile = join(hostDir, `token-${id}`)
  // Older records can use a different case spelling of the same physical directory.
  // Keep using the canonical key path. An unrelated directory or a legacy alias is damaged.
  if (
    record.tokenFile !== tokenFile &&
    (basename(record.tokenFile) !== basename(tokenFile) ||
      record.tokenFile.toLowerCase() !== tokenFile.toLowerCase() ||
      realpathSync.native(dirname(record.tokenFile)) !== hostDir)
  )
    return 'damaged'
  return {
    id,
    state: {
      socket: record.socket,
      tokenFile,
      pid: record.pid,
      startedAt: record.startedAt
    }
  }
}

class RecordChanged extends Error {}

function recordBytes(path: string, platform: NodeJS.Platform): Buffer | null {
  return readBoundedBytesIfPresent(path, MAX_STATE_BYTES, platform !== 'win32')
}

function unreadableRecord(path: string, cause: unknown): SessionHostRefusal {
  return new SessionHostRefusal(
    'identity-unknown',
    `Could not read or verify ${path}. Check access and retry. Session state and credentials preserved.`,
    path,
    undefined,
    { cause }
  )
}

function readBoundedFile(path: string, maxBytes: number): string {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8').trim()
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        /* Diagnostic reads must preserve the original startup error. */
      }
    }
  }
}

function ensurePrivateDir(dir: string, platform: NodeJS.Platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error(`Expected a private directory: ${dir}`)
  if (platform !== 'win32') chmodSync(dir, 0o700)
}

/**
 * Allocate a fresh local socket or Windows named pipe path with a random suffix.
 * On POSIX, respects the 103-byte macOS / 107-byte Linux `sockaddr_un` limit (with
 * headroom for `socket.ts`'s `.recover-<inode>` sibling) and ensures a private `0700` dir.
 */
export function allocateHostSocketPath(userDataDir: string, id: string, platform: NodeJS.Platform): string {
  const path = hostSocketPath(userDataDir, id, platform)
  if (platform !== 'win32') ensurePrivateDir(dirname(path), platform)
  return path
}

function hostSocketPath(userDataDir: string, id: string, platform: NodeJS.Platform, tempRoot = '/tmp'): string {
  if (platform === 'win32') {
    return `\\\\.\\pipe\\vc-host-${id}`
  }
  const maxBytes = platform === 'linux' ? 107 : 103
  const fits = (candidate: string): boolean =>
    Buffer.byteLength(candidate) <= maxBytes &&
    Buffer.byteLength(join(dirname(candidate), '.recover-zzzzzzzzzz')) <= maxBytes

  const uid = process.getuid?.() ?? 'user'
  const candidates = [
    join(userDataDir, 'sh', `${id}.s`),
    join(tempRoot, `vc-sh-${uid}`, `${id}.s`),
    join('/tmp', `vc-sh-${uid}`, `${id}.s`)
  ]
  for (const candidate of candidates) {
    if (fits(candidate)) return candidate
  }
  throw new Error('Could not allocate a Unix socket path within platform sockaddr_un limits')
}

// The previous allocator could put a long-folder endpoint under the caller's temp root.
function generationSockets(dataDir: string, id: string, platform: NodeJS.Platform): string[] {
  return [...new Set([hostSocketPath(dataDir, id, platform), hostSocketPath(dataDir, id, platform, tmpdir())])]
}

function isLocalEndpoint(socket: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return true
  const parent = lstatSync(dirname(socket), { throwIfNoEntry: false })
  return (!parent || parent.isDirectory()) && !lstatSync(socket, { throwIfNoEntry: false })?.isSymbolicLink()
}

function recoveryDigest(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function recordTarget(path: string, state: HostState | 'damaged'): string {
  if (state !== 'damaged')
    return recoveryDigest([path, 'record', state.socket, state.tokenFile, state.pid, state.startedAt])
  const stat = lstatSync(path, { bigint: true })
  return recoveryDigest([path, 'damaged', ...[stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].map(String)])
}

interface ArchiveMove {
  from: string
  to: string
}

async function flushArchive(moves: ArchiveMove[], sleep: (ms: number) => Promise<void>): Promise<void> {
  // Commit destination entries first, including the archive directory's own entry inside session-host.
  const directories = new Set(moves.flatMap(({ to }) => [dirname(to), dirname(dirname(to))]))
  for (const { from } of moves) directories.add(dirname(from))
  for (const directory of directories) await withReadBackoff(() => flushHostDirectory(directory), sleep)
}

async function restoreArchive(moves: ArchiveMove[], sleep: (ms: number) => Promise<void>): Promise<void> {
  // Restore the key before making its record active. Never overwrite a concurrent replacement.
  for (const { from, to } of moves.slice().reverse()) {
    await withReadBackoff(() => {
      if (lstatSync(from, { throwIfNoEntry: false })) throw new Error(`Cannot restore ${to}: ${from} is occupied`)
      renameSync(to, from)
    }, sleep)
  }
  await flushArchive(moves, sleep)
}

async function archiveGenerations(
  statePath: string,
  hostDir: string,
  area: 'retired' | 'quarantine',
  generations: { id: string; hasRecord: boolean }[],
  platform: NodeJS.Platform,
  recoveryTarget: string,
  sleep: (ms: number) => Promise<void>
): Promise<ArchiveMove[]> {
  const folder = join(hostDir, area)
  const moves: ArchiveMove[] = []
  async function move(from: string, to: string): Promise<void> {
    await withReadBackoff(() => renameSync(from, to), sleep)
    moves.push({ from, to })
  }
  try {
    const entry = lstatSync(folder, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw new Error(`Move the entry at ${folder} aside and retry.`)
    await withReadBackoff(() => ensurePrivateDir(folder, platform), sleep)
    for (const { id, hasRecord } of generations) {
      // A prior Fresh can stop between moving the record and its key.
      const saved = !hasRecord && area === 'quarantine' ? generationArchives(folder, id)[0] : undefined
      const partial = saved && !lstatSync(join(folder, saved.stem + '.key'), { throwIfNoEntry: false })
      const stem = join(folder, partial ? saved.stem : allocateArchiveStem(folder, area, id))
      if (hasRecord) await move(statePath, stem + '.json')
      if (id !== 'damaged') {
        const key = join(hostDir, 'token-' + id)
        const entry = lstatSync(key, { throwIfNoEntry: false })
        if (entry?.isDirectory()) throw new Error(`Expected a credential file at ${key}`)
        if (entry) await move(key, stem + '.key') // Rename the entry itself, even for an unusable or linked credential.
      }
    }
    await flushArchive(moves, sleep)
    return moves
  } catch (cause) {
    let detail = cause instanceof Error ? cause.message : String(cause)
    try {
      await restoreArchive(moves, sleep)
    } catch (restoreError) {
      detail += `. Could not finish restoring the archive: ${restoreError instanceof Error ? restoreError.message : restoreError}`
    }
    throw new SessionHostRefusal(
      'archive-unavailable',
      `Could not move the saved host generation into ${folder}. ${detail}`,
      statePath,
      undefined,
      { cause, recoveryTarget }
    )
  }
}

async function acquireLauncherLock(folder: ReturnType<typeof hostFolderIdentity>): Promise<() => void | Promise<void>> {
  if (process.platform === 'darwin') {
    // Darwin open(2) takes an exclusive flock atomically. Node does not export the BSD O_EXLOCK flag.
    const O_EXLOCK = 0x20
    const fd = openSync(
      join(folder.path, 'launcher.lock'),
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_EXLOCK,
      0o600
    )
    return () => {
      try {
        closeSync(fd)
      } catch (error) {
        // close can report a late error after releasing the flock. The number
        // may already belong to another file. Preserve the launcher's outcome.
        try {
          const log = openSync(
            join(folder.path, 'host.log'),
            constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            0o600
          )
          try {
            const entry = fstatSync(log)
            if (entry.isFile() && entry.nlink === 1) writeSync(log, `launcher.lock close error: ${String(error)}\n`)
          } finally {
            closeSync(log)
          }
        } catch {
          /* Logging is best effort after lock release. */
        }
      }
    }
  }
  const key = 'lock-' + folder.id.slice(0, 24)
  const address = process.platform === 'win32' ? hostSocketPath(folder.path, key, 'win32') : '\0vc-host-' + key
  const lock = createServer((peer) => peer.destroy())
  await listenSocket(lock, address)
  return () => new Promise<void>((resolve) => lock.close(() => resolve()))
}

async function withLauncherLock<T extends { client: LauncherClient }>(
  folder: ReturnType<typeof hostFolderIdentity>,
  fn: () => Promise<T>,
  deps: {
    now: () => number
    sleep: (ms: number) => Promise<void>
    timeoutMs: number
  }
): Promise<T> {
  const deadline = deps.now() + deps.timeoutMs
  for (;;) {
    let release: () => void | Promise<void>
    try {
      release = await acquireLauncherLock(folder)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EADDRINUSE' && code !== 'EAGAIN' && code !== 'EWOULDBLOCK' && code !== 'ENOENT') throw error
      const left = deadline - deps.now()
      if (left <= 0) throw new Error(`Timed out waiting for session host launcher lock (${folder.path})`)
      await deps.sleep(Math.min(POLL_INTERVAL_MS, left))
      continue
    }
    try {
      const result = await fn()
      // An earlier start may have renamed the list or removed its marker and
      // then failed its last flush. Even ordinary reuse crosses both barriers.
      const dataDir = dirname(folder.path)
      for (const directory of [folder.path, dataDir]) {
        try {
          await withReadBackoff(() => flushHostDirectory(directory), deps.sleep)
        } catch (cause) {
          result.client.close()
          throw hostWriteFailure(directory, cause, join(dataDir, HOST_STATE_FILE))
        }
      }
      return result
    } finally {
      await release()
    }
  }
}

type ReusedHost<C> = { status: 'reused'; client: C; state: HostState }
type ReuseOutcome<C> = ReusedHost<C> | { status: 'dead' }

// A stale recorded PID can coexist with a live endpoint. Probe without sending a credential.
function endpointIsAbsent(path: string, timeoutMs: number): Promise<boolean> {
  return new Promise((done) => {
    try {
      checkSocketPath(path)
    } catch {
      done(false)
      return
    }
    const peer = createConnection({ path })
    peer.once('connect', () => {
      peer.destroy()
      done(false)
    })
    peer.once('error', (error: NodeJS.ErrnoException) => done(error.code === 'ENOENT' || error.code === 'ECONNREFUSED'))
    peer.setTimeout(timeoutMs, () => {
      peer.destroy()
      done(false)
    })
  })
}

type Endpoint<C> =
  | { kind: 'authenticated'; client: C }
  | {
      kind: 'absent' | 'inconclusive' | 'unverified-folder' | 'read-failed'
      detail: string
      credentialUnusable?: boolean
      foreignFolder?: boolean
    }

async function confirmPublication(client: LauncherClient, statePath: string, state: HostState): Promise<void> {
  try {
    await client.acknowledgePublication()
  } catch (cause) {
    throw new SessionHostRefusal(
      'host-unreachable',
      `The session host did not confirm publication. ${cause instanceof Error ? cause.message : cause}. Session state and token preserved.`,
      statePath,
      undefined,
      { cause, recoveryTarget: recordTarget(statePath, state) }
    )
  }
}

async function adopt<C extends LauncherClient>(
  client: C,
  socket: string,
  tokenFile: string,
  statePath: string,
  publish: (state: HostState) => Promise<void>,
  previous?: HostState
): Promise<ReusedHost<C>> {
  const { hostPid: pid, startedAt } = client.hostInfo
  const state = { socket, tokenFile, pid, startedAt }
  try {
    // Pending also covers a publisher that stopped between rename and the final directory flush.
    if (client.hostInfo.publicationPending || !previous || pid !== previous.pid || startedAt !== previous.startedAt)
      await publish(state)
    if (client.hostInfo.publicationPending) await confirmPublication(client, statePath, state)
    return { status: 'reused', client, state }
  } catch (error) {
    client.close()
    throw error
  }
}

// Look only in this private host directory. Sort before opening credentials or making connections.
function localGenerations(hostDir: string, eligibility: GenerationEligibility, setAsideKeys: string[]): string[] {
  const candidates: { id: string; modified: number }[] = []
  for (const entry of readdirSync(hostDir, { withFileTypes: true })) {
    const name = entry.name
    const id = /^token-([a-f0-9]{12})$/.exec(name)?.[1]
    if (!id) continue
    if (eligibility.isSetAside(id)) {
      if (entry.isFile() || entry.isSymbolicLink()) setAsideKeys.push(id)
      continue
    }
    let modified = 0
    try {
      modified = lstatSync(join(hostDir, name)).mtimeMs
    } catch {
      // Metadata orders the probes. The entry's name still nominates the generation.
    }
    candidates.push({ id, modified })
  }
  return candidates.sort((a, b) => b.modified - a.modified || a.id.localeCompare(b.id)).map(({ id }) => id)
}

type GenerationEndpoint = Pick<HostState, 'socket' | 'tokenFile'>

interface ProbeOptions<C extends LauncherClient> {
  platform: NodeJS.Platform
  folderId: string
  source: 'record' | 'discovery'
  connect: LauncherConnect<C>
  now: () => number
  sleep: (ms: number) => Promise<void>
  reuseTimeoutMs: number
  reuseConnectTimeoutMs: number
}

async function probeGeneration<C extends LauncherClient>(
  { socket, tokenFile }: GenerationEndpoint,
  deps: ProbeOptions<C>,
  budget: number,
  provenToken?: string
): Promise<Endpoint<C>> {
  try {
    if (deps.source === 'discovery' && !isLocalEndpoint(socket, deps.platform))
      return { kind: 'inconclusive', detail: 'The local endpoint path has changed' }
    const credential =
      provenToken === undefined
        ? await readValidatedToken(tokenFile, deps.sleep)
        : { status: 'ok' as const, token: provenToken }
    if (credential.status === 'transient')
      return {
        kind: 'read-failed',
        credentialUnusable: true,
        detail: `Could not read ${tokenFile}: ${credential.error}`
      }
    if (credential.status !== 'ok') {
      const absent = await endpointIsAbsent(socket, budget)
      return {
        kind: absent ? 'absent' : 'inconclusive',
        credentialUnusable: true,
        detail: 'The local host credential is unavailable'
      }
    }
    const client = await deps.connect(socket, credential.token, budget)
    const { folderId } = client.hostInfo
    if (folderId === deps.folderId || (folderId === undefined && deps.source === 'record'))
      return { kind: 'authenticated', client }
    client.close()
    return {
      kind: 'unverified-folder',
      foreignFolder: folderId !== undefined,
      detail:
        folderId === undefined
          ? `The session host authenticated with the key at ${tokenFile} but did not prove its data folder`
          : `The key at ${tokenFile} belongs to a session host in another data folder`
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return {
      kind: code === 'ENOENT' || code === 'ECONNREFUSED' ? 'absent' : 'inconclusive',
      detail: error instanceof Error ? error.message : String(error)
    }
  }
}

async function probeWithBackoff<C extends LauncherClient>(
  target: GenerationEndpoint,
  deps: ProbeOptions<C>,
  deadline: number
): Promise<Endpoint<C>> {
  return retryInconclusive(deps, deadline, (budget) => probeGeneration(target, deps, budget))
}

async function retryInconclusive<T extends { kind: string }>(
  deps: Pick<ProbeOptions<LauncherClient>, 'now' | 'sleep' | 'reuseConnectTimeoutMs'>,
  deadline: number,
  probe: (budget: number) => Promise<T>
): Promise<T> {
  let backoff = 100
  let endpoint = await probe(Math.max(1, Math.min(deps.reuseConnectTimeoutMs, deadline - deps.now())))
  while (endpoint.kind === 'inconclusive' && deps.now() < deadline) {
    await deps.sleep(Math.min(backoff, deadline - deps.now()))
    backoff = Math.min(1000, backoff * 2)
    endpoint = await probe(Math.max(1, Math.min(deps.reuseConnectTimeoutMs, deadline - deps.now())))
  }
  return endpoint
}

async function confirmRestoreTarget(
  client: LauncherClient,
  id: string,
  statePath: string,
  budget: number
): Promise<void> {
  try {
    if (!Array.isArray(await client.request?.({ op: 'census' }, Math.max(1, budget))))
      throw new Error('Invalid census reply')
  } catch (cause) {
    throw new SessionHostRefusal(
      'identity-unknown',
      `Cannot restore generation ${id}. The host does not answer. Check that it is reachable and retry.`,
      statePath,
      undefined,
      { cause }
    )
  }
}

type ReplayResult<C> = { kind: 'proven'; client: C } | { kind: 'absent' | 'inconclusive' }

async function replayProof<C extends LauncherClient>(
  recorded: RecordedGeneration,
  token: string,
  statePath: string,
  deps: ProbeOptions<C>,
  isPidAlive: (pid: number) => boolean
): Promise<ReplayResult<C>> {
  const { id, state } = recorded
  const deadline = deps.now() + deps.reuseTimeoutMs
  const attempt = async (budget: number): Promise<ReplayResult<C> | { kind: 'different' }> => {
    const endpoint = await probeGeneration(state, deps, budget, token)
    if (endpoint.kind === 'absent') return { kind: 'absent' }
    if (endpoint.kind !== 'authenticated')
      return { kind: endpoint.foreignFolder || !isPidAlive(state.pid) ? 'different' : 'inconclusive' }
    const { client } = endpoint
    try {
      const info = client.hostInfo
      if (info.publicationPending || info.hostPid !== state.pid || info.startedAt !== state.startedAt) {
        client.close()
        return { kind: 'different' }
      }
      await confirmRestoreTarget(client, id, statePath, Math.min(budget, deadline - deps.now()))
      return { kind: 'proven', client }
    } catch {
      client.close()
      return { kind: isPidAlive(state.pid) ? 'inconclusive' : 'different' }
    }
  }
  let result = await retryInconclusive(deps, deadline, attempt)
  if (result.kind === 'absent' && isPidAlive(state.pid)) {
    // A still-running target can lose its endpoint briefly. Give it the same
    // grace as a recorded host before accepting a second independent absence.
    await deps.sleep(Math.max(0, Math.min(HOST_EXIT_GRACE_MS, deadline - deps.now())))
    result = await retryInconclusive(deps, deadline, attempt)
  }
  return result.kind === 'different' ? { kind: 'absent' } : result
}

async function restoreGeneration<C extends LauncherClient>(
  id: string,
  hostDir: string,
  statePath: string,
  current: RecordedGeneration | 'damaged' | null,
  getPrevious: () => Promise<{ id: string; bytes: Buffer | null } | null>,
  eligibility: GenerationEligibility,
  verify: () => void,
  deps: ProbeOptions<C>
): Promise<FindOrStartHostResult<C>> {
  const refuse = (message: string): SessionHostRefusal =>
    new SessionHostRefusal('identity-unknown', `Cannot restore generation ${id}. ${message}`, statePath)
  if (!/^[a-f0-9]{12}$/.test(id)) throw refuse('Expected a generation ID.')
  if (current === 'damaged') throw refuse('Retry ordinary startup to identify the current generation first.')
  const inPlace = current?.id === id
  const source = inPlace
    ? { key: current.state.tokenFile, record: undefined, source: null, moveKey: false }
    : await withReadBackoff(() => restoreSource(hostDir, id), deps.sleep)
  const key = await readValidatedToken(source.key, deps.sleep)
  if (key.status !== 'ok' || key.token.length !== HOST_TOKEN_BYTES * 2 || !/^[a-f0-9]+$/.test(key.token))
    throw new SessionHostRefusal(
      'credential-unusable',
      `Restore the original, readable session host key at ${source.key} before restoring generation ${id}.`,
      statePath
    )
  const tokenFile = join(hostDir, 'token-' + id)
  const raw = source.record ? await withReadBackoff(() => recordBytes(source.record!, deps.platform), deps.sleep) : null
  const saved = raw ? parseHostState(raw.toString('utf8'), hostDir) : null
  if (source.record && (!saved || saved === 'damaged' || saved.id !== id))
    throw refuse(`Check the archived record at ${source.record}.`)
  const recorded = inPlace ? current : saved && saved !== 'damaged' ? saved : null
  const sockets = recorded ? [recorded.state.socket] : generationSockets(dirname(hostDir), id, deps.platform)
  for (const socket of sockets) {
    const endpoint = await probeWithBackoff(
      { socket, tokenFile: source.key },
      { ...deps, source: 'discovery' },
      deps.now() + deps.reuseTimeoutMs
    )
    if (endpoint.kind !== 'authenticated') continue
    const client = endpoint.client
    try {
      if (client.hostInfo.publicationPending) throw refuse('This generation was never published and holds no sessions.')
      const state = { socket, tokenFile, pid: client.hostInfo.hostPid, startedAt: client.hostInfo.startedAt }
      const keyBytes = await withReadBackoff(() => readPrivateBytes(source.key, 1024), deps.sleep)
      if (!keyBytes || keyBytes.toString('utf8').trim() !== key.token)
        throw refuse('The credential changed during the handshake. Retry.')
      const unchanged = recorded && recorded.state.pid === state.pid && recorded.state.startedAt === state.startedAt
      const text = unchanged && raw ? raw.toString('utf8') : JSON.stringify(state, null, 2)
      const confirmTarget = (): Promise<void> => confirmRestoreTarget(client, id, statePath, deps.reuseConnectTimeoutMs)
      if (inPlace) {
        if (eligibility.isSetAside(id)) await eligibility.restoreInPlace(id, confirmTarget, verify, deps.sleep)
        else {
          await confirmTarget()
          verify()
        }
        return { client, state, reused: true }
      }
      const previous = await getPrevious()
      await commitRestore(
        hostDir,
        { id, source: source.source, moveKey: source.moveKey, moveRecord: !!(raw && unchanged) },
        state,
        text,
        keyBytes,
        previous,
        eligibility,
        verify,
        confirmTarget,
        deps.sleep
      )
      return { client, state, reused: true }
    } catch (error) {
      client.close()
      throw error
    }
  }
  throw refuse(
    'The host did not prove its identity and data folder. The active generation and archive were preserved. Check that the requested host is reachable and retry.'
  )
}

interface Discovery<C> {
  setAsideKeys: string[]
  generations: string[]
  matches: (GenerationEndpoint & { client: C })[]
  refusalReason?: string
  recoveryTarget: string
}

async function scanGenerations<C extends LauncherClient>(
  hostDir: string,
  eligibility: GenerationEligibility,
  deps: ProbeOptions<C>,
  deadId?: string
): Promise<Discovery<C>> {
  const setAsideKeys: string[] = []
  const generations = localGenerations(hostDir, eligibility, setAsideKeys).filter((id) => id !== deadId)
  const targets = generations.flatMap((id) =>
    generationSockets(dirname(hostDir), id, deps.platform).map((socket) => ({
      socket,
      tokenFile: join(hostDir, `token-${id}`)
    }))
  )
  const results: Endpoint<C>[] = []
  async function probe(indices: number[]): Promise<void> {
    for (let i = 0; i < indices.length; i += DISCOVERY_CONCURRENCY) {
      const deadline = deps.now() + deps.reuseTimeoutMs
      await Promise.all(
        indices.slice(i, i + DISCOVERY_CONCURRENCY).map(async (index) => {
          results[index] = await probeWithBackoff(targets[index], deps, deadline)
        })
      )
    }
  }
  await probe(targets.map((_, i) => i))
  const absent = results.flatMap((reply, i) => (reply.kind === 'absent' ? [i] : []))
  if (absent.length) {
    await deps.sleep(100)
    await probe(absent)
  }
  const matches = new Map<string, GenerationEndpoint & { client: C }>()
  let inconclusive: string | undefined
  let folderRefusal: string | undefined
  const uncertain = new Set<string>()
  for (const [index, reply] of results.entries()) {
    if (reply.kind !== 'authenticated') {
      if (reply.kind === 'unverified-folder') {
        folderRefusal ??= reply.detail
        uncertain.add(JSON.stringify([targets[index].tokenFile, reply.kind]))
      } else if (reply.kind === 'inconclusive' || reply.kind === 'read-failed') {
        inconclusive ??= reply.detail
        uncertain.add(targets[index].tokenFile)
      }
      continue
    }
    const target = targets[index]
    const identity = JSON.stringify([target.tokenFile, reply.client.hostInfo.hostPid, reply.client.hostInfo.startedAt])
    if (matches.has(identity))
      reply.client.close() // Alternate temp roots can reach the same host.
    else matches.set(identity, { ...target, client: reply.client })
  }
  const recoveryTarget = recoveryDigest([
    hostDir,
    'discovery',
    generations.sort(),
    [...matches.keys()].sort(),
    [...uncertain].sort()
  ])
  return {
    setAsideKeys,
    generations,
    matches: [...matches.values()],
    refusalReason: folderRefusal ?? inconclusive,
    recoveryTarget
  }
}

function selectDiscovery<C extends LauncherClient>(
  statePath: string,
  { matches, refusalReason, recoveryTarget }: Discovery<C>
): Discovery<C>['matches'][number] | undefined {
  if (refusalReason !== undefined || matches.length > 1) for (const match of matches) match.client.close()
  if (refusalReason !== undefined) {
    throw new SessionHostRefusal(
      'identity-unknown',
      `Could not verify a discovered session host. ${refusalReason}. Sessions and credentials are preserved.`,
      statePath,
      undefined,
      { recoveryTarget }
    )
  }
  if (matches.length > 1) {
    throw new SessionHostRefusal(
      'ambiguous',
      'Multiple session hosts authenticated. Their sessions and credentials are preserved.',
      statePath,
      undefined,
      { recoveryTarget, pids: [...new Set(matches.map(({ client }) => client.hostInfo.hostPid))].sort((a, b) => a - b) }
    )
  }
  return matches[0]
}

async function adoptDiscovery<C extends LauncherClient>(
  statePath: string,
  scan: Discovery<C>,
  publish: (state: HostState) => Promise<void>
): Promise<ReusedHost<C> | undefined> {
  const match = selectDiscovery(statePath, scan)
  return match && adopt(match.client, match.socket, match.tokenFile, statePath, publish)
}

async function tryReuseRecordedHost<C extends LauncherClient>(
  state: HostState,
  statePath: string,
  deps: ProbeOptions<C> & {
    publish: (state: HostState) => Promise<void>
    isPidAlive: (pid: number) => boolean
    inspectProcess: (state: HostState) => Promise<ProcessIdentity>
  }
): Promise<ReuseOutcome<C>> {
  const { tokenFile } = state
  async function identity(): Promise<ProcessIdentity | 'gone'> {
    return deps.isPidAlive(state.pid) ? deps.inspectProcess(state) : 'gone'
  }

  const endpoint = await probeWithBackoff(state, deps, deps.now() + deps.reuseTimeoutMs)
  if (endpoint.kind === 'authenticated')
    return adopt(endpoint.client, state.socket, tokenFile, statePath, deps.publish, state)

  let processIdentity: ProcessIdentity | 'gone' = 'unknown'
  if (endpoint.kind === 'absent') {
    processIdentity = await identity()
    if (processIdentity === 'ours' || processIdentity === 'unknown') {
      const until = deps.now() + HOST_EXIT_GRACE_MS
      while (deps.now() < until && deps.isPidAlive(state.pid))
        await deps.sleep(Math.min(POLL_INTERVAL_MS, until - deps.now()))
      if (!deps.isPidAlive(state.pid)) processIdentity = 'gone'
      else if (processIdentity === 'ours') processIdentity = await identity()
    }
  }
  // OS inspection and grace can take seconds. Re-read the credential and try the
  // endpoint again before acting on evidence gathered while it was unavailable.
  const last =
    endpoint.kind === 'unverified-folder' || endpoint.kind === 'read-failed'
      ? endpoint
      : await probeGeneration(state, deps, deps.reuseConnectTimeoutMs)
  if (last.kind === 'authenticated') return adopt(last.client, state.socket, tokenFile, statePath, deps.publish, state)
  if (last.kind === 'absent') {
    if (!deps.isPidAlive(state.pid) || processIdentity === 'gone' || processIdentity === 'not-ours')
      return { status: 'dead' }
    if (processIdentity === 'ours')
      throw new SessionHostRefusal(
        'host-unreachable',
        `Session host PID ${state.pid} is still running, but its endpoint is unavailable. Its sessions are unreachable. Session state and token preserved.`,
        statePath,
        state.pid,
        { recoveryTarget: recordTarget(statePath, state) }
      )
  }
  throw new SessionHostRefusal(
    last.credentialUnusable ? 'credential-unusable' : 'identity-unknown',
    `Could not verify the recorded session host. ${last.detail}. Session state and token preserved.`,
    statePath,
    undefined,
    { recoveryTarget: recordTarget(statePath, state) }
  )
}

/**
 * Find a healthy, authenticated session host matching `<userDataDir>/session-host.json`,
 * or start a brand-new detached host process under a fresh socket/pipe name and token.
 */
export async function findOrStartHost<C extends LauncherClient = SessionClient>(
  options: FindOrStartHostOptions<C>
): Promise<FindOrStartHostResult<C>> {
  for (;;) {
    try {
      return await findUnderLock(options)
    } catch (error) {
      if (!(error instanceof RecordChanged)) throw error
      // The folder may now have a different lock inode. Reopen it and discard the superseded choice.
      options = { ...options, recovery: undefined, expectedRecovery: undefined }
    }
  }
}

async function findUnderLock<C extends LauncherClient>(
  options: FindOrStartHostOptions<C>
): Promise<FindOrStartHostResult<C>> {
  const platform = options.platform ?? process.platform
  const now = options.now ?? (() => performance.now())
  const sleep = options.sleep ?? defaultSleep
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  const randomHex = options.randomHex ?? ((bytes: number) => randomBytes(bytes).toString('hex'))
  const connect = (options.connect ??
    ((path, token, handshakeMs) => SessionClient.connect(path, token, undefined, handshakeMs))) as LauncherConnect<C>
  const spawn = options.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts))
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
  const brokerTimeoutMs = options.brokerTimeoutMs ?? DEFAULT_BROKER_TIMEOUT_MS
  const viaBroker = platform === 'win32' && !options.spawn
  const publicationMs =
    options.publicationTimeoutMs ?? Math.ceil(startupTimeoutMs + (viaBroker ? brokerTimeoutMs : 0)) + 5000
  const reuseTimeoutMs = options.reuseTimeoutMs ?? DEFAULT_REUSE_TIMEOUT_MS
  const reuseConnectTimeoutMs = options.reuseConnectTimeoutMs ?? DEFAULT_REUSE_CONNECT_TIMEOUT_MS
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const scrollback = options.scrollback ?? DEFAULT_SCROLLBACK
  ensurePrivateDir(options.userDataDir, platform)
  const directory = join(options.userDataDir, 'session-host')
  ensurePrivateDir(directory, platform)
  const folder = hostFolderIdentity(directory)
  const hostDir = folder.path
  const userDataDir = dirname(hostDir)
  const statePath = join(userDataDir, HOST_STATE_FILE)

  return withLauncherLock(
    folder,
    async () => {
      // 1. Find: re-read state under the lock and classify reuse vs dead vs maybe-alive.
      const eligibility = await GenerationEligibility.open(hostDir, platform, sleep)
      const discoveryOptions: ProbeOptions<C> = {
        platform,
        folderId: folder.id,
        source: 'discovery',
        connect,
        now,
        sleep,
        reuseTimeoutMs,
        reuseConnectTimeoutMs
      }
      const read = (): Buffer | null => recordBytes(statePath, platform)
      async function snapshot(): Promise<{ bytes: Buffer | null; record: RecordedGeneration | 'damaged' | null }> {
        try {
          const bytes = await withReadBackoff(read, sleep)
          const record = bytes && (await withReadBackoff(() => parseHostState(bytes.toString('utf8'), hostDir), sleep))
          return { bytes, record }
        } catch (error) {
          throw unreadableRecord(statePath, error)
        }
      }
      const requested =
        typeof options.recovery === 'object' && 'restore' in options.recovery ? options.recovery.restore : undefined
      let restored: FindOrStartHostResult<C> | undefined
      try {
        const replayed = await resumeRestore(
          hostDir,
          eligibility,
          sleep,
          (id) => generationSockets(userDataDir, id, platform),
          async (id, text, token) => {
            const recorded = parseHostState(text, hostDir)
            if (recorded === 'damaged' || recorded.id !== id) return 'absent'
            const proof = await replayProof(recorded, token, statePath, discoveryOptions, isPidAlive)
            if (proof.kind === 'proven') {
              if (id === requested) restored = { client: proof.client, state: recorded.state, reused: true }
              else proof.client.close()
            }
            return proof.kind
          },
          requested,
          typeof options.recovery === 'object' && 'abandonRestore' in options.recovery
            ? options.recovery.abandonRestore
            : undefined,
          options.expectedRecovery
        )
        if (restored) return restored
        if (replayed && options.recovery === 'quarantine')
          options = { ...options, recovery: undefined, expectedRecovery: undefined }
      } catch (error) {
        restored?.client.close()
        throw error
      }
      const { bytes, record } = await snapshot()
      let expected = bytes
      const restore =
        requested !== undefined &&
        (record === 'damaged' || record?.id !== requested || eligibility.isSetAside(requested))
          ? requested
          : undefined
      function verifyRecord(): void {
        let current: Buffer | null
        try {
          current = read()
        } catch (error) {
          throw unreadableRecord(statePath, error)
        }
        if (current === null ? expected !== null : !expected?.equals(current)) throw new RecordChanged()
      }
      const withVerification = (action: () => void): Promise<void> =>
        withReadBackoff(
          action,
          sleep,
          (error) => error instanceof SessionHostRefusal && error.code === 'identity-unknown'
        )
      let recordRenamed = false
      async function publish(state: HostState): Promise<void> {
        try {
          await withReadBackoff(
            () =>
              writeHostState(statePath, state, verifyRecord, () => {
                recordRenamed = true
              }),
            sleep,
            (error) =>
              !recordRenamed &&
              error instanceof SessionHostRefusal &&
              (error.code === 'identity-unknown' || error.code === 'archive-unavailable')
          )
        } catch (cause) {
          if (recordRenamed) {
            try {
              await flushPublishedFile(statePath, JSON.stringify(state, null, 2), sleep)
              return
            } catch (error) {
              throw hostWriteFailure(statePath, error)
            }
          }
          if (cause instanceof RecordChanged || cause instanceof SessionHostRefusal) throw cause
          throw hostWriteFailure(statePath, cause)
        }
      }
      const probeOptions: ProbeOptions<C> = {
        ...discoveryOptions,
        source: record && record !== 'damaged' ? 'record' : 'discovery'
      }
      if (restore !== undefined) {
        const id = restore
        const getPrevious = async (): Promise<{ id: string; bytes: Buffer | null } | null> => {
          if (record && record !== 'damaged' && expected) return { id: record.id, bytes: expected }
          // Identify a recordless incumbent without publishing or acknowledging it before the switch.
          const scan = await scanGenerations(hostDir, eligibility, { ...probeOptions, source: 'discovery' }, id)
          const previous = selectDiscovery(statePath, scan)
          if (!previous) return null
          previous.client.close()
          return { id: hostGenerationId(previous.socket)!, bytes: null }
        }
        try {
          return await restoreGeneration(
            id,
            hostDir,
            statePath,
            record,
            getPrevious,
            eligibility,
            verifyRecord,
            probeOptions
          )
        } catch (error) {
          if (error instanceof SessionHostRefusal) throw error
          if (error instanceof RecordChanged)
            throw new SessionHostRefusal(
              'identity-unknown',
              'The active record changed during restore. Retry.',
              statePath
            )
          throw new SessionHostRefusal(
            'archive-unavailable',
            `Could not complete restore of ${id} in ${hostDir}. Check access and retry. ${error instanceof Error ? error.message : error}`,
            statePath,
            undefined,
            { cause: error }
          )
        }
      }
      let previousState = record === 'damaged' ? null : record
      const wantsFresh = (target: string): boolean =>
        options.recovery === 'quarantine' &&
        (options.expectedRecovery === undefined || options.expectedRecovery === target)
      async function archiveFresh(
        ids: string[],
        moves: { id: string; hasRecord: boolean }[],
        target: string
      ): Promise<void> {
        await eligibility.setAsideForFresh(ids, sleep)
        try {
          if (moves.length) await archiveGenerations(statePath, hostDir, 'quarantine', moves, platform, target, sleep)
        } catch (cause) {
          if (ids.length) throw committedFreshPending(statePath, ids, cause)
          throw cause
        }
      }
      let wholeRecordSetAsideByChoice = false
      if (previousState) {
        if (options.recovery === 'quarantine' && options.expectedRecovery === undefined)
          throw new SessionHostRefusal(
            'recovery-unbound',
            'This fresh-start request does not identify the current session host record. Retry to check the current host.',
            statePath
          )
        const target = recordTarget(statePath, previousState.state)
        wholeRecordSetAsideByChoice = wantsFresh(target)
        if (wholeRecordSetAsideByChoice || eligibility.isSetAside(previousState.id)) {
          await withVerification(verifyRecord)
          await archiveFresh([previousState.id], [{ id: previousState.id, hasRecord: true }], target)
          expected = null
          previousState = null
        }
      }
      const retire = async (prior: RecordedGeneration): Promise<ArchiveMove[]> => {
        await withVerification(verifyRecord)
        let moves: ArchiveMove[]
        try {
          // A held flush can fail the list write after its rename has landed.
          await withReadBackoff(() => eligibility.setAside([prior.id]), sleep)
          moves = await archiveGenerations(
            statePath,
            hostDir,
            'retired',
            [{ id: prior.id, hasRecord: true }],
            platform,
            recordTarget(statePath, prior.state),
            sleep
          )
        } catch (error) {
          // The files are still in place; the list must not file this dead generation under quarantine/.
          try {
            await withReadBackoff(() => eligibility.undoSwitch(prior.id, false, null), sleep)
          } catch {
            /* Preserve the archive refusal. */
          }
          throw error
        }
        expected = null
        return moves
      }
      if (previousState) {
        const outcome = await tryReuseRecordedHost(previousState.state, statePath, {
          ...probeOptions,
          publish,
          isPidAlive,
          inspectProcess: options.inspectProcess ?? ((state) => inspectRecordedHost(state.pid, state.socket))
        })
        if (outcome.status === 'reused') {
          return { client: outcome.client, state: outcome.state, reused: true }
        }
      }
      if (!wholeRecordSetAsideByChoice) {
        const scan = await scanGenerations(
          hostDir,
          eligibility,
          { ...probeOptions, source: 'discovery' },
          previousState?.id
        )
        // A damaged record identifies no generation. Bind its archive refusal to both its bytes' identity
        // and the discovery results while the same launcher lock still protects the decision.
        const target =
          record === 'damaged'
            ? recoveryDigest([recordTarget(statePath, 'damaged'), scan.recoveryTarget])
            : scan.recoveryTarget
        // A click about a recordless scan cannot authorize replacing an intervening whole record.
        const fresh = (record === null || record === 'damaged') && wantsFresh(target)
        try {
          if (previousState && (scan.refusalReason || scan.matches.length)) await retire(previousState)
          const moves = record === 'damaged' ? [{ id: 'damaged', hasRecord: true }] : []
          if (fresh || moves.length) await withVerification(verifyRecord)
          if (fresh) {
            const ids = new Set(scan.matches.map((match) => hostGenerationId(match.socket)!))
            for (const id of ids) moves.push({ id, hasRecord: false })
            await archiveFresh(scan.generations, moves, target)
          } else if (moves.length) {
            await archiveGenerations(statePath, hostDir, 'quarantine', moves, platform, target, sleep)
          }
          if (record === 'damaged') expected = null
        } catch (error) {
          for (const match of scan.matches) match.client.close()
          throw error
        }
        if (fresh) {
          for (const match of scan.matches) match.client.close()
        } else {
          const found = await adoptDiscovery(statePath, scan, publish)
          if (found) return { client: found.client, state: found.state, reused: true }
          if (!previousState && scan.setAsideKeys.length) {
            const remaining = scan.setAsideKeys.map((id) => ({ id, hasRecord: false }))
            await archiveFresh(scan.setAsideKeys, remaining, target)
          }
        }
      }

      // 2. Start: spawn a detached host process under a fresh random socket/pipe and private token.
      const entryPath = options.entryPath ?? resolveHostEntryPath(options.mainDir)
      if (!options.spawn && !existsSync(entryPath)) {
        throw new Error(`Session host entry not found at ${entryPath}`)
      }

      let id = randomHex(6)
      while (eligibility.isSetAside(id)) id = randomHex(6)
      const token = randomHex(HOST_TOKEN_BYTES)
      const socket = allocateHostSocketPath(userDataDir, id, platform)
      const tokenFile = join(hostDir, `token-${id}`)
      const logFile = join(hostDir, 'host.log')
      const stderrFile = join(hostDir, `startup-${id}.err`)
      try {
        await writeHostCredential(tokenFile, token, sleep)
      } catch (error) {
        throw hostWriteFailure(tokenFile, error, statePath)
      }

      const execPath = options.execPath ?? process.execPath
      const args = [
        entryPath,
        '--socket',
        socket,
        '--token-file',
        tokenFile,
        '--log',
        logFile,
        '--scrollback',
        String(scrollback),
        '--publication-ms',
        String(publicationMs)
      ]
      const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' }

      let child: LauncherChild
      let ownsStderr = false
      function startupRefusal(message: string, cause?: unknown): SessionHostRefusal {
        const detail = ownsStderr ? readBoundedFile(stderrFile, MAX_STDERR_BYTES) : ''
        return new SessionHostRefusal(
          'host-unreachable',
          detail ? message + ': ' + detail : message,
          statePath,
          undefined,
          { cause }
        )
      }
      try {
        const stderrFd = openSync(stderrFile, 'wx', 0o600)
        ownsStderr = true
        try {
          const cwd = hostWorkingDirectory()
          child = viaBroker
            ? await startWindowsHost(execPath, args, cwd, env, stderrFile, brokerTimeoutMs, isPidAlive)
            : spawn(execPath, args, {
                detached: true,
                stdio: ['ignore', 'ignore', stderrFd],
                windowsHide: true,
                cwd,
                env
              })
        } finally {
          closeSync(stderrFd)
        }
      } catch (spawnError) {
        const refusal =
          spawnError instanceof SessionHostRefusal
            ? spawnError
            : startupRefusal(
                `Could not start the session host. ${String(spawnError)}. Retry after checking the startup error.`,
                spawnError
              )
        safeUnlink(tokenFile)
        if (ownsStderr) safeUnlink(stderrFile)
        throw refusal
      }
      const deadline = now() + startupTimeoutMs
      child.unref?.()

      let earlyFailure: string | null = null
      const onError = (err: Error): void => {
        earlyFailure ??= `Session host failed to spawn: ${err.message}`
      }
      const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
        earlyFailure ??= `Session host exited before completing handshake (code=${String(code)}, signal=${String(signal)})`
      }
      child.once?.('error', onError)
      child.once?.('exit', onExit)

      let lastError = 'no response from session host'
      try {
        for (;;) {
          if (child.isExited?.()) earlyFailure ??= 'Session host exited before completing handshake'
          if (earlyFailure) {
            const err = startupRefusal(earlyFailure)
            safeUnlink(tokenFile)
            safeUnlink(stderrFile)
            throw err
          }
          const remaining = deadline - now()
          if (remaining <= 0) {
            const err = startupRefusal(`Session host failed to start within ${startupTimeoutMs} ms (${lastError})`)
            safeUnlink(tokenFile)
            safeUnlink(stderrFile)
            throw err
          }
          let client: C
          try {
            client = await connect(socket, token, Math.min(remaining, 2000))
          } catch (error) {
            if (earlyFailure) {
              const err = startupRefusal(earlyFailure)
              safeUnlink(tokenFile)
              safeUnlink(stderrFile)
              throw err
            }
            lastError = error instanceof Error ? error.message : String(error)
            const left = deadline - now()
            if (left <= 0) continue
            await sleep(Math.min(POLL_INTERVAL_MS, left))
            continue
          }

          const state: HostState = {
            socket,
            tokenFile,
            pid: client.hostInfo.hostPid,
            startedAt: client.hostInfo.startedAt
          }
          let retired: ArchiveMove[] | undefined
          try {
            if (previousState) retired = await retire(previousState)
            await publish(state)
          } catch (publishError) {
            const superseded =
              publishError instanceof RecordChanged ||
              (publishError instanceof SessionHostRefusal && publishError.code === 'identity-unknown')
            if (!recordRenamed) {
              try {
                if (client.cancelPublication) {
                  await client.cancelPublication()
                  if (!superseded) safeUnlink(tokenFile)
                }
              } catch {
                /* A simultaneous publisher or lease expiry won. Preserve its credential. */
              }
              if (retired && previousState && !superseded) {
                try {
                  if (!lstatSync(statePath, { throwIfNoEntry: false })) await restoreArchive(retired, sleep)
                } catch {
                  /* A held rollback leaves the original files in retired/. */
                }
                try {
                  const priorId = previousState.id
                  await withReadBackoff(() => eligibility.undoSwitch(priorId, false, null), sleep)
                } catch {
                  /* Preserve the original typed publication refusal. */
                }
              }
            }
            client.close()
            if (!superseded) safeUnlink(stderrFile)
            throw publishError
          }
          // Once the record exists, an unheard reply may already have committed the host.
          // Preserve the record and credential so the next authenticated launcher can recover it.
          try {
            await confirmPublication(client, statePath, state)
          } catch (error) {
            client.close()
            throw error
          } finally {
            safeUnlink(stderrFile)
          }
          return { client, state, reused: false }
        }
      } finally {
        child.off?.('error', onError)
        child.off?.('exit', onExit)
      }
    },
    { now, sleep, timeoutMs: lockTimeoutMs }
  )
}
