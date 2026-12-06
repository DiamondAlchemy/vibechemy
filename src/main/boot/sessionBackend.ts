/**
 * The boot branch between the two session backends. On tmux it does nothing
 * and returns no viewer factory, so PtyBridge keeps its default tmux attach
 * client. On the host it finds or starts the session host, installs the host
 * drop-in as the active backend and returns a viewer factory over the same
 * client. The host-only modules are imported here, on demand, so the tmux path
 * never loads them at startup. On the host it also honours
 * `MC_SESSION_HOST_RECOVERY=restore:<id>` for one start (a retry after a refused
 * restore is an ordinary start) and writes to the boot log, at each
 * start, a bounded summary of what is set aside and, per generation the start
 * sets aside, the value that brings it back. Going back from a pending restore
 * whose target does not answer is passed to the launcher bound to the refusal shown.
 */
import type { FindOrStartHostOptions, FindOrStartHostResult } from '../sessionhost/launcher'
import type { SessionBackend } from '../sessions/backend'
import type { ViewerPtyFactory } from '../sessions/PtyBridge'
import type { SessionBackendKind } from '../sessions/selectBackend'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  asHostRefusal,
  HostRecoveryQuit,
  parseHostRecoveryEnv,
  setAsideEvents,
  setAsideSummary,
  type HostRecoveryChoice,
  type HostRecoveryRequest,
  type HostRefusalFacts
} from './hostRecovery'
import { formatBootLine, type BootFields } from './bootLog'
import type { HostControl } from './hostShutdown'

export interface HostModules {
  findOrStartHost: typeof import('../sessionhost/launcher').findOrStartHost
  inspectRecordedHost: typeof import('../sessionhost/processIdentity').inspectRecordedHost
  createHostTmuxApi: typeof import('../sessions/hostTmuxApi').createHostTmuxApi
  createHostViewerPty: typeof import('../sessions/hostViewerPty').createHostViewerPty
}

export async function loadHostModules(): Promise<HostModules> {
  const [launcher, identity, api, viewer] = await Promise.all([
    import('../sessionhost/launcher'),
    import('../sessionhost/processIdentity'),
    import('../sessions/hostTmuxApi'),
    import('../sessions/hostViewerPty')
  ])
  return {
    findOrStartHost: launcher.findOrStartHost,
    inspectRecordedHost: identity.inspectRecordedHost,
    createHostTmuxApi: api.createHostTmuxApi,
    createHostViewerPty: viewer.createHostViewerPty
  }
}

export interface WireSessionBackendOptions {
  kind: SessionBackendKind
  userDataDir: string
  /** Directory of the built main entry, where `sessionhost.js` sits. */
  mainDir: string
  /** The identity's socket name, reported by the host drop-in's `tmuxSocket()`. */
  socket: string
  setSessionBackend: (api: SessionBackend) => void
  /** Asked on each typed launcher refusal; without it a refusal is surfaced like any launcher error. */
  chooseRecovery?: (refusal: HostRefusalFacts) => Promise<HostRecoveryChoice>
  /** The environment that carries `MC_SESSION_HOST_RECOVERY`. */
  recoveryEnv?: NodeJS.ProcessEnv
  /** Reads the set-aside generation ids, or null when the list cannot be read. */
  readSetAside?: (userDataDir: string) => string[] | null
  /** Ages, in milliseconds, of the generations that have files in the host folder. */
  readAges?: (userDataDir: string) => ReadonlyMap<string, number>
  /** Waits before each further read of a list that could not be read (default `SET_ASIDE_RETRY_MS`). */
  setAsideRetryMs?: readonly number[]
  /** The persistent boot log; the console when absent. */
  log?: (fields: BootFields) => void
  /** Receives a narrow shutdown/census handle for the connected session host (host backend only). */
  onHostControl?: (control: HostControl) => void
  /** Injectable PID-liveness check used before process-identity inspection (defaults to `process.kill(pid, 0)`). */
  isPidAlive?: (pid: number) => boolean
  loadHost?: () => Promise<HostModules>
}

/** Another program may hold the list for a moment; a read that fails is tried again after each wait. */
export const SET_ASIDE_RETRY_MS: readonly number[] = [50, 100, 200]

async function readRetrying(read: () => string[] | null, waits: readonly number[]): Promise<string[] | null> {
  let ids = read()
  for (const wait of waits) {
    if (ids) break
    await new Promise((resolve) => setTimeout(resolve, wait))
    ids = read()
  }
  return ids
}

const GENERATION_IN_NAME = /(?<![0-9a-f])([0-9a-f]{12})(?![0-9a-f])/

/** Newest modification time per generation id named by a file in the host folder, quarantine or retired. */
export function readGenerationAges(userDataDir: string): Map<string, number> {
  const ages = new Map<string, number>()
  const hostDir = join(userDataDir, 'session-host')
  for (const dir of [hostDir, join(hostDir, 'quarantine'), join(hostDir, 'retired')]) {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      const id = GENERATION_IN_NAME.exec(name)?.[1]
      if (!id) continue
      try {
        const age = lstatSync(join(dir, name)).mtimeMs
        if (age > (ages.get(id) ?? -Infinity)) ages.set(id, age)
      } catch {
        // gone between the listing and the stat
      }
    }
  }
  return ages
}

/** The launcher's set-aside list, read only to report what a start set aside; the launcher owns its meaning. */
export function readSetAsideIds(userDataDir: string): string[] | null {
  try {
    const ids: unknown = JSON.parse(readFileSync(join(userDataDir, 'session-host', 'set-aside.json'), 'utf8'))
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids : null
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null
  }
}

/** Refusals answered in one boot; the headless choice answers without a dialog, so a state that keeps changing must end. */
export const HOST_RECOVERY_ROUNDS = 8

async function findWithRecovery(
  host: HostModules,
  options: WireSessionBackendOptions,
  request: HostRecoveryRequest
): Promise<FindOrStartHostResult> {
  const plain = { userDataDir: options.userDataDir, mainDir: options.mainDir }
  let attempt: FindOrStartHostOptions =
    request.kind === 'restore' ? { ...plain, recovery: { restore: request.id } } : plain
  for (let round = 0; ; round++) {
    try {
      return await host.findOrStartHost(attempt)
    } catch (error) {
      const refusal = asHostRefusal(error)
      if (!refusal || !options.chooseRecovery || round === HOST_RECOVERY_ROUNDS) throw error
      const restoring =
        typeof attempt.recovery === 'object' && 'restore' in attempt.recovery ? attempt.recovery.restore : undefined
      const choice = await options.chooseRecovery(
        restoring === undefined ? refusal : { ...refusal, restoreId: restoring }
      )
      if (choice === 'quit') throw new HostRecoveryQuit()
      attempt =
        choice === 'quarantine'
          ? {
              ...plain,
              recovery: 'quarantine',
              ...(refusal.recoveryTarget === undefined ? {} : { expectedRecovery: refusal.recoveryTarget })
            }
          : choice === 'abandon' && refusal.abandon
            ? {
                ...plain,
                recovery: { abandonRestore: refusal.abandon.id },
                expectedRecovery: refusal.abandon.expectedRecovery
              }
            : plain
    }
  }
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export async function wireSessionBackend(options: WireSessionBackendOptions): Promise<ViewerPtyFactory | undefined> {
  if (options.kind !== 'host') return undefined
  const request = parseHostRecoveryEnv(options.recoveryEnv ?? {})
  const host = await (options.loadHost ?? loadHostModules)()
  const readOnce = options.readSetAside ?? readSetAsideIds
  const readSetAside = (): Promise<string[] | null> =>
    readRetrying(() => readOnce(options.userDataDir), options.setAsideRetryMs ?? SET_ASIDE_RETRY_MS)
  const log = options.log ?? ((fields: BootFields) => console.log('[session-host]', formatBootLine(new Date(), fields)))
  const summarise = (ids: string[]): void => {
    const summary = setAsideSummary(
      ids,
      (options.readAges ?? readGenerationAges)(options.userDataDir),
      join(options.userDataDir, 'session-host', 'set-aside.json')
    )
    if (summary) log(summary)
  }
  const before = await readSetAside()
  if (before) summarise(before)
  let found: FindOrStartHostResult
  try {
    found = await findWithRecovery(host, options, request)
  } finally {
    const after = await readSetAside()
    // An inconclusive first read still leaves the restore hint, from the state after the start.
    if (!before && after) summarise(after)
    for (const fields of setAsideEvents(before, after)) log(fields)
  }
  const { client, state } = found
  if (options.onHostControl) {
    const isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    let connectionClosed = false
    void client.closed.then(() => {
      connectionClosed = true
    })
    options.onHostControl({
      pid: client.hostInfo.hostPid,
      closed: client.closed,
      isClosed: () => connectionClosed,
      livePaneCount: async (timeoutMs = 5_000) => {
        const list = await client.request({ op: 'census' }, timeoutMs)
        return list.filter((s) => !s.dead && !s.stopping).length
      },
      shutdown: async (timeoutMs = 15_000) => {
        await client.request({ op: 'shutdown' }, timeoutMs)
      },
      inspectProcess: async () => {
        const pid = client.hostInfo.hostPid
        if (!isPidAlive(pid)) return 'gone'
        return await host.inspectRecordedHost(pid, state.socket)
      }
    })
  }
  options.setSessionBackend(host.createHostTmuxApi(client, { socket: options.socket }))
  return (tmuxName, cols, rows) => host.createHostViewerPty(client, tmuxName, { cols, rows })
}
