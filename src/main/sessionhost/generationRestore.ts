// A restore decision covers two generations. Commit it before moving anything, and
// finish it under the launcher lock before the next boot considers any host.
import { appendFileSync, lstatSync, mkdirSync, renameSync, unlinkSync, type Stats } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import { allocateArchiveStem, generationArchives, parseArchiveStem } from './archiveStem'
import {
  flushHostDirectory,
  HOST_STATE_FILE,
  hostWriteFailure,
  hostFolderId,
  MAX_STATE_BYTES,
  readBoundedBytesIfPresent,
  readPrivateBytes,
  withReadBackoff,
  publishDecision,
  writeDurableFile
} from './hostRecord'
import { committedRestorePending, SessionHostRefusal } from './hostRefusal'
import type { HostState } from './launcher'
import type { GenerationEligibility } from './generationEligibility'

const idFormat = z.string().regex(/^[a-f0-9]{12}$/)
const hashFormat = z.string().regex(/^[a-f0-9]{64}$/)
const archive = z.object({
  area: z.enum(['quarantine', 'retired']),
  stem: z.string().refine((stem) => parseArchiveStem(stem) !== undefined, 'Invalid archive stem')
})
type Archive = z.infer<typeof archive>
const decision = z
  .object({
    id: idFormat,
    keyHash: hashFormat,
    folderId: hashFormat,
    recordHash: hashFormat,
    socketHash: hashFormat,
    // Diagnostic spelling only. No file operation or connection uses this journal field.
    endpointLabel: z.string().optional(),
    decisionId: z.string().uuid().optional(),
    pid: z.number().int().positive(),
    startedAt: z.number().int().nonnegative(),
    source: archive.nullable(),
    wasSetAside: z.boolean().default(true),
    moveKey: z.boolean(),
    moveRecord: z.boolean(),
    previous: z
      .object({
        id: idFormat,
        hash: hashFormat.nullable(),
        wasSetAside: z.boolean().default(false),
        hasKey: z.boolean(),
        destination: archive
      })
      .nullable()
  })
  .refine(
    (p) =>
      (!p.source ? !p.moveRecord && !p.moveKey : parseArchiveStem(p.source.stem)?.id === p.id) &&
      (!p.previous || (p.previous.id !== p.id && parseArchiveStem(p.previous.destination.stem)?.id === p.previous.id)),
    'Invalid generation or archive source in restore decision'
  )
type Decision = z.infer<typeof decision>
const journal = 'restore-pending.json'
const abandoning = 'restore-abandoning.json'
const operatorAbandon = 'restore-operator-abandoning.json'
type RollbackMarker = typeof abandoning | typeof operatorAbandon
type Replay = RollbackMarker | { prove: ReplayProof; binding: string }
type ReplayProof = (id: string, record: string, token: string) => Promise<'proven' | 'absent' | 'inconclusive'>
const entry = (path: string): Stats | undefined => lstatSync(path, { throwIfNoEntry: false })
const digest = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex')
// Older journals embedded a complete record. Derive its fingerprints without following its paths.
function readDecision(bytes: Buffer): Decision {
  const value = JSON.parse(bytes.toString('utf8'))
  if (typeof value?.text !== 'string') return decision.parse(value)
  const record = JSON.parse(value.text)
  return decision.parse({
    ...value,
    folderId: digest(dirname(record.tokenFile)),
    recordHash: digest(value.text),
    socketHash: digest(record.socket),
    pid: record.pid,
    startedAt: record.startedAt
  })
}

type SocketCandidates = (id: string) => string[]
function archiveStem(hostDir: string, slot: Archive, allowMissingFolder = false): string {
  const folder = join(hostDir, slot.area)
  const directory = entry(folder)
  if (directory ? !directory.isDirectory() : !allowMissingFolder)
    throw new Error(`Expected a private archive directory at ${folder}`)
  return join(folder, slot.stem)
}

export function restoreSource(
  hostDir: string,
  id: string
): { key: string; record?: string; source: Archive | null; moveKey: boolean } {
  idFormat.parse(id)
  const root = join(hostDir, 'token-' + id)
  for (const area of ['quarantine', 'retired'] as const) {
    const folder = join(hostDir, area)
    const directoryEntry = entry(folder)
    if (!directoryEntry) continue
    if (!directoryEntry.isDirectory()) throw new Error(`Expected a private archive directory at ${folder}`)
    for (const { stem } of generationArchives(folder, id)) {
      const record = join(folder, stem + '.json'),
        key = join(folder, stem + '.key')
      const moveKey = !entry(root)
      if (!entry(key) && moveKey) continue
      return { key: moveKey ? key : root, record: entry(record) ? record : undefined, source: { area, stem }, moveKey }
    }
  }
  return { key: root, source: null, moveKey: false }
}

// An unreadable journal can still be valid. Only a diagnosed format or file-type error warrants removal advice.
async function readJournal(
  file: string,
  sleep: (ms: number) => Promise<void>
): Promise<{ plan: Decision; binding: string } | null> {
  const recordPath = join(dirname(dirname(file)), HOST_STATE_FILE)
  let bytes: Buffer | null
  try {
    bytes = await withReadBackoff(
      () => readPrivateBytes(file, MAX_STATE_BYTES * 4, process.platform !== 'win32'),
      sleep
    )
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new SessionHostRefusal(
      'archive-unavailable',
      `Could not read ${file}. Keep the journal, check access and retry. ${String(cause)}`,
      recordPath,
      undefined,
      { cause }
    )
  }
  try {
    if (!bytes) throw new Error('Expected a bounded regular journal file')
    return { plan: readDecision(bytes), binding: digest(bytes) }
  } catch (cause) {
    throw new SessionHostRefusal(
      'archive-unavailable',
      `Unusable restore journal at ${file}. Removing it leaves files where they are and does not roll back the restore. ${String(cause)}`,
      recordPath,
      undefined,
      { cause }
    )
  }
}

// Retry file operations separately so a sharing violation never repeats a proof or changes rollback direction.
interface RestoreFiles {
  run<T>(operation: () => T): Promise<T>
  flush(directory: string): Promise<void>
  move(from: string, to: string): Promise<void>
  complete(hostDir: string, marker: string, log: string): Promise<void>
}

function restoreFiles(sleep: (ms: number) => Promise<void>): RestoreFiles {
  const run = <T>(operation: () => T): Promise<T> => withReadBackoff(operation, sleep)
  const flush = (directory: string): Promise<void> => run(() => flushHostDirectory(directory))
  async function move(from: string, to: string): Promise<void> {
    await run(() => {
      if (entry(to)) {
        if (entry(from)) throw new Error(`Both ${from} and ${to} are occupied`)
      } else renameSync(from, to)
    })
    await flush(dirname(to))
    await flush(dirname(from))
  }
  async function complete(hostDir: string, marker: string, log: string): Promise<void> {
    await run(() => appendFileSync(join(hostDir, 'host.log'), log + '\n', { mode: 0o600, flush: true }))
    await run(() => unlinkSync(join(hostDir, marker)))
    await flush(hostDir)
  }
  return { run, flush, move, complete }
}

// Each reverse move is safe to repeat after a process exit. Only a record synthesized
// by this journal has no original path to return to.
async function undo(
  hostDir: string,
  plan: Decision,
  list: GenerationEligibility,
  source: string | null,
  published: boolean,
  marker: RollbackMarker,
  io: RestoreFiles,
  read: (file: string) => Promise<Buffer | null>
): Promise<void> {
  const path = join(dirname(hostDir), HOST_STATE_FILE)
  if (published) {
    if (plan.moveRecord && source) await io.move(path, source + '.json')
    else {
      await io.run(() => unlinkSync(path))
      await io.flush(dirname(path))
    }
  }
  if (plan.moveKey && source) await io.move(join(hostDir, 'token-' + plan.id), source + '.key')
  const prior = plan.previous
  if (prior) {
    const destination = await io.run(() => archiveStem(hostDir, prior.destination, true))
    if (prior.hasKey && (await io.run(() => entry(destination + '.key'))))
      await io.move(destination + '.key', join(hostDir, 'token-' + prior.id))
    if (prior.hash) {
      const archived = await io.run(() => entry(destination + '.json'))
      const bytes = await read(archived ? destination + '.json' : path)
      if (!bytes || digest(bytes) !== prior.hash) throw new Error(`Cannot verify the previous record for ${prior.id}`)
      if (archived) await io.move(destination + '.json', path)
    }
    // Also cover an interruption immediately after a reverse rename and before its flush.
    if (await io.run(() => entry(dirname(destination)))) await io.flush(dirname(destination))
  }
  if (source) await io.flush(dirname(source))
  await io.flush(dirname(path))
  await io.flush(hostDir)
  await io.run(() => list.undoSwitch(plan.id, marker === operatorAbandon || plan.wasSetAside, prior))
  await io.complete(
    hostDir,
    marker,
    marker === operatorAbandon
      ? `Operator abandoned the pending restore of ${plan.id}. Target and sessions kept. Previous generation: ${prior?.id ?? 'none'}.`
      : `Abandoned interrupted restore of ${plan.id} because the target no longer answers. Previous generation: ${prior?.id ?? 'none'}.`
  )
}

async function finish(
  hostDir: string,
  plan: Decision,
  list: GenerationEligibility,
  sleep: (ms: number) => Promise<void>,
  candidates: SocketCandidates,
  replay?: Replay,
  committedText?: string
): Promise<void | 'absent'> {
  const path = join(dirname(hostDir), HOST_STATE_FILE)
  const io = restoreFiles(sleep)
  const target = join(hostDir, 'token-' + plan.id)
  const read = (file: string, limit = MAX_STATE_BYTES): Promise<Buffer | null> =>
    withReadBackoff(() => readBoundedBytesIfPresent(file, limit, limit === 1024 || process.platform !== 'win32'), sleep)
  const prior = plan.previous
  const source = await io.run(() => plan.source && archiveStem(hostDir, plan.source))
  if (prior) await io.run(() => archiveStem(hostDir, prior.destination, true))
  const log = await io.run(() => entry(join(hostDir, 'host.log')))
  if (log && (!log.isFile() || log.nlink !== 1)) throw new Error('Expected a private host log')
  const before = await read(path)
  const published = !!before && digest(before) === plan.recordHash
  if (before && !published && (!prior || digest(before) !== prior.hash))
    throw new Error(`A different record is active at ${path}`)
  const key = await read(
    plan.moveKey && source && !(await io.run(() => entry(target))) ? source + '.key' : target,
    1024
  )
  if (!key || digest(key) !== plan.keyHash) throw new Error(`The proven key for ${plan.id} changed`)
  // Flush again on replay in case the original writer stopped immediately after renaming the journal.
  await io.flush(hostDir)
  if (typeof replay === 'string') return undo(hostDir, plan, list, source, !!published, replay, io, read)
  // Fingerprints identify exact bytes even in a copy. Only the original folder can
  // reconstruct a target address or use a credential for the forward decision.
  let text = committedText
  const foreign = replay && plan.folderId !== (await io.run(() => hostFolderId(hostDir)))
  if (replay && !foreign) {
    const localRecord = published ? before : source ? await read(source + '.json') : null
    if (localRecord && digest(localRecord) === plan.recordHash) text = localRecord.toString('utf8')
    else if (!plan.moveRecord) {
      const sockets = await io.run(() => candidates(plan.id))
      if (localRecord) {
        const saved = JSON.parse(localRecord.toString('utf8'))
        if (typeof saved.socket === 'string') sockets.push(saved.socket)
      }
      const socket = sockets.find((address) => digest(address) === plan.socketHash)
      if (socket) {
        const candidate = JSON.stringify(
          { socket, tokenFile: target, pid: plan.pid, startedAt: plan.startedAt },
          null,
          2
        )
        if (digest(candidate) === plan.recordHash) text = candidate
      }
    }
  }
  const proof = !replay
    ? 'proven'
    : foreign
      ? 'absent'
      : text
        ? await replay.prove(plan.id, text, key.toString('utf8').trim())
        : 'inconclusive'
  if (replay && proof === 'inconclusive') {
    const endpoint = text
      ? JSON.parse(text).socket
      : plan.endpointLabel
        ? resolve(hostDir, plan.endpointLabel)
        : candidates(plan.id).find((socket) => digest(socket) === plan.socketHash)
    if (typeof endpoint !== 'string' || digest(endpoint) !== plan.socketHash)
      throw new Error(`Could not identify the journal endpoint for ${plan.id}`)
    throw new SessionHostRefusal(
      'restore-target-unreachable',
      `Restore target ${plan.id} (PID ${plan.pid}, ${endpoint}) does not answer. Retry waits for this target. Go back to the previous host to keep the target and its sessions set aside for a later restore. Quit keeps the decision pending. A fresh start is unavailable while this restore is pending.`,
      path,
      plan.pid,
      {
        restoreTarget: { id: plan.id, pid: plan.pid, endpoint },
        recovery: { abandonRestore: plan.id },
        expectedRecovery: replay.binding
      }
    )
  }
  if (proof === 'absent') {
    // Pin the rollback direction before its first change. A returning host cannot
    // reverse a half-completed rollback on the next boot.
    await io.run(() => renameSync(join(hostDir, journal), join(hostDir, abandoning)))
    try {
      await io.flush(hostDir)
      await undo(hostDir, plan, list, source, !!published, abandoning, io, read)
      return 'absent'
    } catch (error) {
      throw committedRestorePending(path, plan.id, error, true)
    }
  }
  await io.run(() => list.switchActive(plan.id, prior?.id))
  if (prior) {
    await io.run(() => mkdirSync(join(hostDir, prior.destination.area), { recursive: true, mode: 0o700 }))
    await io.flush(hostDir)
    const destination = await io.run(() => archiveStem(hostDir, prior.destination))
    if (before && !published) await io.move(path, destination + '.json')
    else if (prior.hash !== null) {
      const saved = await read(destination + '.json')
      if (!saved || digest(saved) !== prior.hash) throw new Error(`Missing previous record at ${destination}.json`)
      await io.flush(dirname(destination))
      await io.flush(dirname(path))
    }
    if (prior.hasKey) await io.move(join(hostDir, 'token-' + prior.id), destination + '.key')
  }
  if (plan.moveKey && source) await io.move(source + '.key', target)
  const verifyPublication = (): void => {
    const active = readBoundedBytesIfPresent(path, MAX_STATE_BYTES, process.platform !== 'win32')
    if (active ? digest(active) !== plan.recordHash : published)
      throw new Error(`The active record changed during restore at ${path}`)
  }
  if (plan.moveRecord && source) {
    const saved = published ? before : await read(source + '.json')
    if (!saved || digest(saved) !== plan.recordHash) throw new Error(`The archived record at ${source}.json changed`)
    await io.run(verifyPublication)
    try {
      await io.move(source + '.json', path)
    } catch (error) {
      throw hostWriteFailure(path, error)
    }
  } else if (!published) {
    if (!text || digest(text) !== plan.recordHash) throw new Error('Missing proven target record')
    const contents = text
    await io.run(() => writeDurableFile(path, contents, verifyPublication))
  }
  await io.flush(dirname(path))
  await io.complete(
    hostDir,
    journal,
    `Explicit restore made ${plan.id} active; previous generation ${prior?.id ?? 'none'}.`
  )
}

export async function resumeRestore(
  hostDir: string,
  list: GenerationEligibility,
  sleep: (ms: number) => Promise<void>,
  candidates: SocketCandidates,
  prove: ReplayProof,
  requested: string | undefined,
  abandonId?: string,
  expectedRecovery?: string
): Promise<boolean> {
  for (const marker of [operatorAbandon, abandoning, journal] as const) {
    const file = join(hostDir, marker)
    const saved = await readJournal(file, sleep)
    if (!saved) continue
    const { plan, binding } = saved
    let replay: Replay = marker === journal ? { prove, binding } : marker
    const recordPath = join(dirname(hostDir), HOST_STATE_FILE)
    const folderId = await withReadBackoff(() => hostFolderId(hostDir), sleep).catch((cause) => {
      throw committedRestorePending(recordPath, plan.id, cause, marker !== journal)
    })
    const sameFolder = plan.folderId === folderId
    if (marker === journal && requested !== undefined && requested !== plan.id && sameFolder)
      throw new SessionHostRefusal(
        'identity-unknown',
        `Restore of ${plan.id} is pending. Retry ordinary startup to finish it before restoring ${requested}.`,
        recordPath
      )
    if (
      typeof replay !== 'string' &&
      abandonId === plan.id &&
      (expectedRecovery === undefined || replay.binding === expectedRecovery) &&
      sameFolder
    ) {
      try {
        await withReadBackoff(() => renameSync(file, join(hostDir, operatorAbandon)), sleep)
      } catch (cause) {
        throw new SessionHostRefusal(
          'archive-unavailable',
          `Go back for ${plan.id} was not recorded. Nothing changed. Retry to check the pending restore and see the available choices. ${String(cause)}`,
          recordPath,
          undefined,
          { cause }
        )
      }
      replay = operatorAbandon
    }
    try {
      const outcome = await finish(hostDir, plan, list, sleep, candidates, replay)
      if (outcome === 'absent' && sameFolder && requested === plan.id)
        throw new SessionHostRefusal(
          'identity-unknown',
          `Restore target ${plan.id} no longer answers. The switch was undone. Retry ordinary startup to select an eligible host.`,
          recordPath
        )
    } catch (error) {
      if (
        error instanceof SessionHostRefusal &&
        (error.code === 'identity-unknown' ||
          error.code === 'restore-target-unreachable' ||
          error.code === 'restore-committed-pending')
      )
        throw error
      throw committedRestorePending(recordPath, plan.id, error, typeof replay === 'string')
    }
    return true
  }
  return false
}

export async function commitRestore(
  hostDir: string,
  restore: Pick<Decision, 'id' | 'source' | 'moveKey' | 'moveRecord'>,
  state: HostState,
  text: string,
  keyBytes: Buffer,
  previous: { id: string; bytes: Buffer | null } | null,
  list: GenerationEligibility,
  verify: () => void,
  confirmTarget: () => Promise<void>,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const slot = (id: string): Archive => {
    const folder = join(hostDir, 'quarantine')
    const existing = entry(folder)
    if (existing && !existing.isDirectory()) throw new Error(`Expected a private archive directory at ${folder}`)
    return { area: 'quarantine', stem: allocateArchiveStem(folder, 'quarantine', id) }
  }
  const plan: Decision = {
    ...restore,
    folderId: hostFolderId(hostDir),
    recordHash: digest(text),
    socketHash: digest(state.socket),
    endpointLabel: process.platform === 'win32' ? state.socket : relative(hostDir, state.socket),
    decisionId: randomUUID(),
    pid: state.pid,
    startedAt: state.startedAt,
    keyHash: digest(keyBytes),
    wasSetAside: list.isSetAside(restore.id),
    previous: previous && {
      id: previous.id,
      wasSetAside: list.isSetAside(previous.id),
      hash: previous.bytes ? digest(previous.bytes) : null,
      hasKey: !!entry(join(hostDir, 'token-' + previous.id)),
      destination: slot(previous.id)
    }
  }
  await publishDecision(
    join(hostDir, journal),
    JSON.stringify(plan),
    async () => {
      verify()
      await confirmTarget()
    },
    sleep,
    (cause) => committedRestorePending(join(dirname(hostDir), HOST_STATE_FILE), plan.id, cause)
  )
  try {
    await finish(hostDir, plan, list, sleep, () => [state.socket], undefined, text)
  } catch (error) {
    throw committedRestorePending(join(dirname(hostDir), HOST_STATE_FILE), plan.id, error)
  }
}
