// Inject one filesystem hold at each of the four commit boundaries on the normal launcher path.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  mkdtempSync,
  readFileSync,
  existsSync,
  writeFileSync,
  realpathSync,
  rmSync
} from 'node:fs'
import { afterEach, expect, it, vi } from 'vitest'
import { allocateArchiveStem, parseArchiveStem } from './archiveStem'
import { hostFolderId, HOST_STATE_FILE } from './hostRecord'
import { SessionHostRefusal, type FindOrStartHostOptions, type LauncherClient } from './launcher'
import { launchCheckingRefusals as findOrStartHost, refusedRecordTarget } from './fixtures/refusedRecordTarget'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    closeSync: vi.fn(fs.closeSync),
    openSync: vi.fn(fs.openSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    renameSync: vi.fn(fs.renameSync)
  }
})
afterEach(() => {
  vi.resetAllMocks()
})

function hostOptions(dir: string): FindOrStartHostOptions<LauncherClient> {
  const folder = join(dir, 'session-host')
  let pid = 40
  const pids = new Map<string, number>()
  return {
    userDataDir: dir,
    sleep: async () => {},
    spawn: () => ({ pid: ++pid }),
    connect: async (address: string) => {
      if (!pids.has(address)) pids.set(address, pid)
      return {
        hostInfo: { protocol: 3 as const, hostPid: pids.get(address)!, startedAt: 1, folderId: hostFolderId(folder) },
        acknowledgePublication: async () => {},
        request: async () => [],
        close: () => {}
      }
    }
  }
}

it.each([
  'replay read',
  'replay key',
  'persistent replay key',
  'journal rename',
  'journal flush',
  'journal close',
  'outgoing key',
  'persistent key hold',
  'in-place flush'
])('reports the decision on disk after a hold at %s', async (fault) => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-restore-io-')))
  const folder = join(dir, 'session-host'),
    record = join(dir, HOST_STATE_FILE),
    journal = join(folder, 'restore-pending.json'),
    list = join(folder, 'set-aside.json')
  const options = hostOptions(dir)
  try {
    const target = await findOrStartHost(options),
      id = target.state.tokenFile.slice(-12)
    const current =
      fault === 'in-place flush'
        ? target
        : await findOrStartHost({
            ...options,
            recovery: 'quarantine',
            expectedRecovery: await refusedRecordTarget(dir)
          })
    if (fault === 'in-place flush') writeFileSync(list, JSON.stringify([id]))
    const before = [readFileSync(record), readFileSync(list)]
    let flush = false,
      holds = 0
    function hold(): never {
      holds++
      throw Object.assign(new Error('review sharing violation'), { code: 'EBUSY' })
    }
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === journal && fault === 'journal rename' && !holds) hold()
      if (
        from === current.state.tokenFile &&
        ((fault === 'outgoing key' && !holds) || fault === 'persistent key hold' || fault.includes('replay'))
      )
        hold()
      fs.renameSync(from, to)
      flush =
        (to === journal && (fault === 'journal flush' || fault === 'journal close')) ||
        (to === list && fault === 'in-place flush')
    })
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (flush && !holds && fault !== 'journal close') hold()
      fs.fsyncSync(fd)
    })
    vi.mocked(closeSync).mockImplementation((fd) => {
      fs.closeSync(fd)
      if (flush && !holds && fault === 'journal close') hold()
    })
    const attempt = findOrStartHost({ ...options, recovery: { restore: id } })
    if (fault === 'journal rename') {
      await expect(attempt).rejects.toMatchObject({ code: 'archive-unavailable', canStartFresh: false })
      expect([readFileSync(record), readFileSync(list)]).toEqual(before)
      expect(existsSync(journal)).toBe(false)
    } else if (fault.includes('replay')) {
      await expect(attempt).rejects.toMatchObject({ code: 'restore-committed-pending' })
      const decision = readFileSync(journal)
      holds = 0
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (to === target.state.tokenFile && ((fault === 'replay key' && !holds) || fault === 'persistent replay key'))
          hold()
        fs.renameSync(from, to)
      })
      vi.mocked(openSync).mockImplementation((...args) => {
        if (args[0] === journal && fault === 'replay read') hold()
        return fs.openSync(...args)
      })
      const replay = findOrStartHost(options)
      if (fault === 'replay key') expect((await replay).state).toEqual(target.state)
      else {
        const failure = await replay.catch((e: Error) => e)
        expect(failure).toMatchObject({ message: expect.stringMatching(/keep.*retry/i), canStartFresh: false })
        expect((failure as Error).message).not.toMatch(/remov|discard/i)
        expect(readFileSync(journal)).toEqual(decision)
      }
      vi.mocked(openSync).mockReset()
    } else if (fault === 'persistent key hold') {
      await expect(attempt).rejects.toMatchObject({
        code: 'restore-committed-pending',
        canStartFresh: false,
        message: expect.stringContaining(
          `The decision to switch to ${id} is recorded. The next start resumes it and checks that ${id} still answers. If the target is gone, the switch is undone.`
        )
      })
      expect(holds).toBeGreaterThan(1)
      expect(existsSync(journal)).toBe(true)
    } else {
      expect((await attempt).state).toEqual(target.state)
      expect(existsSync(journal)).toBe(false)
    }
    expect(holds).toBeGreaterThan(0)
    vi.mocked(renameSync).mockReset()
    expect((await findOrStartHost(options)).state).toEqual(fault === 'journal rename' ? current.state : target.state)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each([-1e30, -1, 0, 1, 17, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE])(
  'discovers and replays the archives written with wall time %s',
  async (wallTime) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-archive-clock-')))
    const options = hostOptions(dir)
    const now = vi.spyOn(Date, 'now')
    try {
      const target = await findOrStartHost(options)
      const id = target.state.tokenFile.slice(-12)
      now.mockReturnValue(wallTime)
      const other = await findOrStartHost({
        ...options,
        recovery: 'quarantine',
        expectedRecovery: await refusedRecordTarget(dir)
      })
      let cut = false
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (from === other.state.tokenFile) {
          cut = true
          throw Object.assign(new Error('hold before archiving key'), { code: 'EBUSY' })
        }
        fs.renameSync(from, to)
      })
      await expect(findOrStartHost({ ...options, recovery: { restore: id } })).rejects.toMatchObject({
        code: 'restore-committed-pending'
      })
      expect(cut).toBe(true)
      now.mockRestore()
      vi.mocked(renameSync).mockReset()
      expect((await findOrStartHost(options)).state).toEqual(target.state)
      expect(
        (await findOrStartHost({ ...options, recovery: { restore: other.state.tokenFile.slice(-12) } })).state
      ).toEqual(other.state)
    } finally {
      now.mockRestore()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('keeps both occupied archive entries when the largest safe clock value collides twice', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-stamp-'))
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER)
  try {
    const id = 'aaaaaaaaaaaa'
    const first = allocateArchiveStem(dir, 'quarantine', id)
    writeFileSync(join(dir, first + '.key'), 'first')
    const second = allocateArchiveStem(dir, 'quarantine', id)
    writeFileSync(join(dir, second + '.json'), 'second')
    const third = allocateArchiveStem(dir, 'quarantine', id)
    expect(new Set([first, second, third]).size).toBe(3)
    for (const stem of [first, second, third]) expect(parseArchiveStem(stem)?.id).toBe(id)
    expect(readFileSync(join(dir, first + '.key'), 'utf8')).toBe('first')
    expect(readFileSync(join(dir, second + '.json'), 'utf8')).toBe('second')
  } finally {
    clock.mockRestore()
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each(['session-host', 'userData'])(
  'refuses reuse and closes the client when the final %s directory flush stays held',
  async (held) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-start-barrier-')))
    const hostDir = join(dir, 'session-host')
    const options = hostOptions(dir)
    try {
      const first = await findOrStartHost(options)
      const close = vi.fn()
      const connect = async (): Promise<LauncherClient> => ({ ...first.client, close })
      const path = held === 'session-host' ? hostDir : dir
      let attempts = 0
      vi.mocked(openSync).mockImplementation((...args) => {
        if (args[0] === path) {
          attempts++
          throw Object.assign(new Error('directory held'), { code: 'EBUSY' })
        }
        return fs.openSync(...args)
      })
      await expect(findOrStartHost({ ...options, connect })).rejects.toMatchObject({
        code: 'archive-unavailable',
        recordPath: join(dir, HOST_STATE_FILE),
        message: expect.stringContaining(path)
      })
      expect(close).toHaveBeenCalledOnce()
      expect(attempts).toBe(3)
      vi.mocked(openSync).mockReset()
      expect((await findOrStartHost(options)).state).toEqual(first.state)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

async function interruptSwitch(
  options: FindOrStartHostOptions<LauncherClient>,
  id: string,
  outgoingKey: string
): Promise<void> {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(renameSync).mockImplementation((from, to) => {
    if (from === outgoingKey) throw Object.assign(new Error('held outgoing key'), { code: 'EBUSY' })
    fs.renameSync(from, to)
  })
  try {
    await expect(findOrStartHost({ ...options, recovery: { restore: id } })).rejects.toMatchObject({
      code: 'restore-committed-pending'
    })
  } finally {
    vi.mocked(renameSync).mockReset()
  }
}

it.each([1, 3])('reports the recorded direction when the Go back rename fails %i time(s)', async (holds) => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-go-back-')))
  const folder = join(dir, 'session-host'),
    pending = join(folder, 'restore-pending.json')
  try {
    const options = hostOptions(dir)
    const target = await findOrStartHost(options),
      id = target.state.tokenFile.slice(-12)
    const incumbent = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: await refusedRecordTarget(dir)
    })
    await interruptSwitch(options, id, incumbent.state.tokenFile)
    const decision = readFileSync(pending)
    let attempts = 0
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === pending && ++attempts <= holds)
        throw Object.assign(new Error('Go back marker held'), { code: 'EBUSY' })
      fs.renameSync(from, to)
    })
    const back = findOrStartHost({
      ...options,
      recovery: { abandonRestore: id },
      expectedRecovery: createHash('sha256').update(decision).digest('hex')
    })
    if (holds === 1) {
      expect((await back).state).toEqual(incumbent.state)
      expect(existsSync(pending)).toBe(false)
    } else {
      await expect(back).rejects.toMatchObject({
        code: 'archive-unavailable',
        canStartFresh: false,
        message: expect.stringMatching(/go back.*not recorded.*nothing changed.*retry/is)
      })
      expect(readFileSync(pending)).toEqual(decision)
      expect(existsSync(join(folder, 'restore-operator-abandoning.json'))).toBe(false)
      expect((await findOrStartHost(options)).state).toEqual(target.state)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.skipIf(process.platform !== 'darwin').each(['client', 'refusal'])(
  'preserves the %s after a late launcher lock close error',
  async (outcome) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-lock-close-')))
    const folder = join(dir, 'session-host'),
      lock = join(folder, 'launcher.lock')
    const options = hostOptions(dir)
    try {
      const first = await findOrStartHost(options)
      if (outcome === 'refusal') writeFileSync(join(folder, 'set-aside.json'), '{')
      let lockFd: number | undefined,
        failures = 0
      vi.mocked(openSync).mockImplementation((...args) => {
        const fd = fs.openSync(...args)
        if (args[0] === lock) lockFd = fd
        return fd
      })
      vi.mocked(closeSync).mockImplementation((fd) => {
        fs.closeSync(fd)
        if (fd === lockFd) {
          lockFd = undefined
          failures++
          throw Object.assign(new Error('late lock close error'), { code: 'EIO' })
        }
      })
      const attempt = findOrStartHost(options)
      if (outcome === 'client') {
        const result = await attempt
        expect(result.state).toEqual(first.state)
        expect(await result.client.request!({ op: 'census' }, 100)).toEqual([])
        result.client.close()
      } else
        await expect(attempt).rejects.toMatchObject({
          code: 'archive-unavailable',
          message: expect.stringContaining('set-aside.json')
        })
      expect(failures).toBe(1)
      expect(readFileSync(join(folder, 'host.log'), 'utf8')).toMatch(/launcher.lock.*late lock close error/)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('preserves a newer journal for the same target when another launcher submits a stale Go back choice', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-stale-restore-')))
  try {
    const options = hostOptions(dir)
    const target = await findOrStartHost(options),
      id = target.state.tokenFile.slice(-12)
    const incumbent = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: await refusedRecordTarget(dir)
    })
    const pending = join(dir, 'session-host', 'restore-pending.json')
    const paused = {
      ...options,
      reuseTimeoutMs: 0,
      isPidAlive: () => true,
      connect: async () => {
        throw new Error('paused target')
      }
    }
    await interruptSwitch(options, id, incumbent.state.tokenFile)
    const stale = await findOrStartHost(paused).catch((e: unknown) => e)
    if (!(stale instanceof SessionHostRefusal) || !stale.recovery) throw new Error('expected first bound Go back')
    // A second launcher finishes the old decision, switches back, then records
    // another interrupted restore of the same target using a new decision ID.
    expect((await findOrStartHost(options)).state).toEqual(target.state)
    expect(
      (await findOrStartHost({ ...options, recovery: { restore: incumbent.state.tokenFile.slice(-12) } })).state
    ).toEqual(incumbent.state)
    await interruptSwitch(options, id, incumbent.state.tokenFile)
    const replacement = readFileSync(pending),
      binding = createHash('sha256').update(replacement).digest('hex')
    expect(stale.expectedRecovery).not.toBe(binding)
    await expect(
      findOrStartHost({ ...paused, recovery: stale.recovery, expectedRecovery: stale.expectedRecovery })
    ).rejects.toMatchObject({
      code: 'restore-target-unreachable',
      recovery: stale.recovery,
      expectedRecovery: binding
    })
    expect(readFileSync(pending)).toEqual(replacement)
    expect((await findOrStartHost({ ...options, recovery: stale.recovery, expectedRecovery: binding })).state).toEqual(
      incumbent.state
    )
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each(['one record hold', 'persistent record hold', 'before list rename'])(
  'reports the Start Fresh commit point for %s',
  async (fault) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-fresh-hold-')))
    try {
      const options = hostOptions(dir)
      const prior = await findOrStartHost(options)
      const id = prior.state.tokenFile.slice(-12)
      const record = join(dir, HOST_STATE_FILE)
      const folder = join(dir, 'session-host')
      const list = join(folder, 'set-aside.json')
      const key = readFileSync(prior.state.tokenFile)
      const binding = await refusedRecordTarget(dir)
      let holds = 0
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (fault === 'before list rename' ? to === list : from === record && (fault !== 'one record hold' || !holds)) {
          holds++
          throw Object.assign(new Error('held fresh choice'), { code: 'EBUSY' })
        }
        fs.renameSync(from, to)
      })
      const fresh = findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery: binding })
      if (fault === 'before list rename') {
        await expect(fresh).rejects.toMatchObject({
          code: 'archive-unavailable',
          message: expect.stringMatching(/nothing changed/i)
        })
        expect(existsSync(list)).toBe(false)
        expect((await findOrStartHost(options)).state).toEqual(prior.state)
        return
      }
      if (fault === 'one record hold') expect((await fresh).reused).toBe(false)
      else {
        await expect(fresh).rejects.toMatchObject({
          code: 'restore-committed-pending',
          canStartFresh: false,
          message: expect.stringContaining('restore:' + id)
        })
        expect(holds).toBe(3)
        expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([id])
        vi.mocked(renameSync).mockReset()
        expect((await findOrStartHost(options)).reused).toBe(false)
      }
      expect(readFileSync(join(folder, 'quarantine', '0-' + id + '.key'))).toEqual(key)
      expect((await findOrStartHost({ ...options, recovery: { restore: id } })).state).toEqual(prior.state)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('finishes the recorded Start Fresh moves on Retry after a recordless archive hold', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-recordless-fresh-hold-')))
  try {
    const options = hostOptions(dir)
    const host = await findOrStartHost(options)
    const folder = join(dir, 'session-host')
    const other = join(folder, 'token-123456789abc')
    rmSync(join(dir, HOST_STATE_FILE))
    writeFileSync(other, 'b'.repeat(64))
    const refusal = await findOrStartHost(options).catch((e: unknown) => e)
    if (!(refusal instanceof SessionHostRefusal) || !refusal.recoveryTarget) throw new Error('expected bound refusal')
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (from === other) throw Object.assign(new Error('key held'), { code: 'EBUSY' })
      fs.renameSync(from, to)
    })
    await expect(
      findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery: refusal.recoveryTarget })
    ).rejects.toMatchObject({ code: 'restore-committed-pending', canStartFresh: false })
    vi.mocked(renameSync).mockReset()
    expect((await findOrStartHost(options)).reused).toBe(false)
    for (const path of [host.state.tokenFile, other]) {
      expect(existsSync(path)).toBe(false)
      expect(existsSync(join(folder, 'quarantine', '0-' + path.slice(-12) + '.key'))).toBe(true)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each(['one hold', 'persistent hold', 'rollback key held'])(
  'publishes a replacement after retirement or cancels its own pending host (%s)',
  async (fault) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-retire-publish-')))
    try {
      const options = hostOptions(dir)
      const prior = await findOrStartHost(options)
      const path = join(dir, HOST_STATE_FILE),
        folder = join(dir, 'session-host')
      const id = prior.state.tokenFile.slice(-12)
      const raw = readFileSync(path)
      const cancel = vi.fn(async () => {})
      const next = {
        ...options,
        isPidAlive: (pid: number) => pid !== prior.state.pid,
        connect: async (address: string, token: string, timeout?: number) => {
          if (address === prior.state.socket) throw Object.assign(new Error('dead host'), { code: 'ENOENT' })
          return { ...(await options.connect!(address, token, timeout)), cancelPublication: cancel }
        }
      }
      let holds = 0,
        cleanupHolds = 0
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (to === path && String(from).endsWith('.tmp') && (fault !== 'one hold' || !holds)) {
          holds++
          throw Object.assign(new Error('record publication held'), { code: 'EBUSY' })
        }
        if (fault === 'rollback key held' && to === prior.state.tokenFile) {
          cleanupHolds++
          throw Object.assign(new Error('separate rollback hold'), { code: 'EBUSY' })
        }
        fs.renameSync(from, to)
      })
      const attempt = findOrStartHost(next)
      if (fault === 'one hold') {
        expect((await attempt).reused).toBe(false)
        expect(holds).toBe(1)
        expect(cancel).not.toHaveBeenCalled()
      } else {
        await expect(attempt).rejects.toMatchObject({
          code: 'archive-unavailable',
          message: expect.stringContaining('record publication held')
        })
        expect(holds).toBe(3)
        expect(cancel).toHaveBeenCalledOnce()
        expect(JSON.parse(readFileSync(join(folder, 'set-aside.json'), 'utf8'))).not.toContain(id)
        expect(
          fs.readdirSync(folder).filter((entry) => entry.startsWith('token-') && !prior.state.tokenFile.endsWith(entry))
        ).toEqual([])
        if (fault === 'rollback key held') {
          expect(cleanupHolds).toBe(3)
          return
        }
        expect(readFileSync(path)).toEqual(raw)
        vi.mocked(renameSync).mockReset()
        expect((await findOrStartHost(next)).reused).toBe(false)
      }
      expect(readFileSync(join(folder, 'retired', id + '.json'))).toEqual(raw)
      expect(existsSync(join(folder, 'quarantine'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it.each(['operator go-back', 'automatic'])(
  'reports the rollback wording for a held move after the %s marker rename, and the next start completes the rollback',
  async (kind) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-rollback-held-')))
    const folder = join(dir, 'session-host'),
      pending = join(folder, 'restore-pending.json')
    const marker = join(folder, kind === 'automatic' ? 'restore-abandoning.json' : 'restore-operator-abandoning.json')
    try {
      const options = hostOptions(dir)
      const target = await findOrStartHost(options),
        id = target.state.tokenFile.slice(-12)
      const incumbent = await findOrStartHost({
        ...options,
        recovery: 'quarantine',
        expectedRecovery: await refusedRecordTarget(dir)
      })
      await interruptSwitch(options, id, incumbent.state.tokenFile)
      const decision = readFileSync(pending)
      let marked = false
      vi.mocked(renameSync).mockImplementation((from, to) => {
        if (marked) throw Object.assign(new Error('rollback move held'), { code: 'EBUSY' })
        fs.renameSync(from, to)
        if (to === marker) marked = true
      })
      const next =
        kind === 'automatic'
          ? {
              ...options,
              isPidAlive: (pid: number) => pid !== target.state.pid,
              connect: async (address: string, token: string, timeout?: number) => {
                if (address === target.state.socket) throw Object.assign(new Error('target gone'), { code: 'ENOENT' })
                return options.connect!(address, token, timeout)
              }
            }
          : {
              ...options,
              recovery: { abandonRestore: id },
              expectedRecovery: createHash('sha256').update(decision).digest('hex')
            }
      const rollback = new RegExp(`The decision to undo the switch to ${id} is recorded`)
      await expect(findOrStartHost(next)).rejects.toMatchObject({
        code: 'restore-committed-pending',
        message: expect.stringMatching(rollback)
      })
      expect(existsSync(marker)).toBe(true)
      const replayed = { ...next, recovery: undefined, expectedRecovery: undefined }
      await expect(findOrStartHost(replayed)).rejects.toMatchObject({
        code: 'restore-committed-pending',
        message: expect.stringMatching(rollback)
      })
      vi.mocked(renameSync).mockReset()
      expect((await findOrStartHost(replayed)).state).toEqual(incumbent.state)
      expect(existsSync(marker)).toBe(false)
      expect(existsSync(pending)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)
