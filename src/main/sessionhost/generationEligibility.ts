import { dirname, join } from 'node:path'
import {
  HOST_STATE_FILE,
  hostWriteFailure,
  readPrivateRecord,
  withReadBackoff,
  publishDecision,
  writeDurableFile
} from './hostRecord'
import { committedFreshPending, committedRestorePending, SessionHostRefusal } from './hostRefusal'

const generationId = /^[0-9a-f]{12}$/
const maxListBytes = 8 * 1024 * 1024

/** Open under the launcher lock. Only an explicit restore removes an ID. */
export class GenerationEligibility {
  private constructor(
    private readonly file: string,
    private ids: Set<string>
  ) {}

  static async open(
    hostDir: string,
    platform: NodeJS.Platform,
    sleep: (ms: number) => Promise<void>
  ): Promise<GenerationEligibility> {
    const file = join(hostDir, 'set-aside.json')
    try {
      const text = await withReadBackoff(() => readPrivateRecord(file, maxListBytes, platform !== 'win32'), sleep)
      const ids: unknown = text === null ? null : JSON.parse(text)
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && generationId.test(id)))
        throw new Error('Expected a JSON array of generation IDs')
      return new GenerationEligibility(file, new Set(ids))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new GenerationEligibility(file, new Set())
      throw listError(file, error)
    }
  }

  isSetAside(id: string): boolean {
    return this.ids.has(id)
  }

  setAside(ids: string[]): void {
    if (!ids.length) return
    for (const id of ids) this.ids.add(id)
    this.save()
  }

  async setAsideForFresh(ids: string[], sleep: (ms: number) => Promise<void>): Promise<void> {
    if (!ids.length) return
    const record = join(dirname(dirname(this.file)), HOST_STATE_FILE)
    const next = new Set([...this.ids, ...ids])
    const pending = (cause: unknown): SessionHostRefusal => committedFreshPending(record, ids, cause)
    try {
      await publishDecision(this.file, this.serialize(next), undefined, sleep, pending)
    } catch (cause) {
      if (cause instanceof SessionHostRefusal && cause.code === 'restore-committed-pending') throw cause
      if (ids.every((id) => this.isSetAside(id))) throw pending(cause)
      throw new SessionHostRefusal(
        'archive-unavailable',
        `Start Fresh was not recorded. Nothing changed. ${cause instanceof Error ? cause.message : String(cause)}`,
        record,
        undefined,
        { cause: cause instanceof SessionHostRefusal ? cause.cause : cause }
      )
    }
    this.ids = next
  }

  switchActive(id: string, previous?: string): void {
    this.ids.delete(id)
    if (previous) this.ids.add(previous)
    this.save()
  }

  async restoreInPlace(
    id: string,
    confirmTarget: () => Promise<void>,
    verify: () => void,
    sleep: (ms: number) => Promise<void>
  ): Promise<void> {
    const next = new Set(this.ids)
    next.delete(id)
    await publishDecision(
      this.file,
      this.serialize(next),
      async () => {
        await confirmTarget()
        verify()
      },
      sleep,
      (cause) => committedRestorePending(join(dirname(dirname(this.file)), HOST_STATE_FILE), id, cause)
    )
    this.ids.delete(id)
  }

  undoSwitch(id: string, wasSetAside: boolean, prior: { id: string; wasSetAside: boolean } | null): void {
    const entries = [{ id, wasSetAside }, ...(prior ? [prior] : [])]
    if (entries.every((entry) => this.ids.has(entry.id) === entry.wasSetAside)) return
    const next = new Set(this.ids)
    for (const entry of entries) {
      if (entry.wasSetAside) next.add(entry.id)
      else next.delete(entry.id)
    }
    this.save(next)
    this.ids = next
  }

  private serialize(ids: Set<string>): string {
    const contents = JSON.stringify([...ids].sort()) + '\n'
    if (Buffer.byteLength(contents) > maxListBytes)
      throw hostWriteFailure(this.file, new Error('The set-aside list exceeds its size limit'))
    return contents
  }

  private save(ids = this.ids): void {
    try {
      writeDurableFile(this.file, this.serialize(ids))
    } catch (error) {
      if (error instanceof SessionHostRefusal) throw error
      throw hostWriteFailure(this.file, error)
    }
  }
}

function listError(file: string, cause: unknown): SessionHostRefusal {
  return new SessionHostRefusal(
    'archive-unavailable',
    `Could not use the set-aside list ${file}. Check access or restore the list from a known copy. Moving it aside discards every set-aside decision. ${cause instanceof Error ? cause.message : cause}`,
    join(dirname(dirname(file)), HOST_STATE_FILE),
    undefined,
    { cause }
  )
}
