import { refusedRecordTarget } from './fixtures/refusedRecordTarget'
import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  fstatSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { findOrStartHost } from './launcher'
import {
  HOST_STATE_FILE,
  hostFolderIdentity,
  readPrivateRecord,
  writeHostCredential,
  writeHostState
} from './hostRecord'

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    closeSync: vi.fn(fs.closeSync),
    fsyncSync: vi.fn(fs.fsyncSync),
    openSync: vi.fn(fs.openSync),
    readSync: vi.fn(fs.readSync),
    renameSync: vi.fn(fs.renameSync),
    rmSync: vi.fn(fs.rmSync)
  }
})

it.each(['record', 'credential', 'list'].flatMap((file) => [false, true].map((persistent) => ({ file, persistent }))))(
  'retries a held $file before acting (persistent: $persistent)',
  async ({ file, persistent }) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-held-file-')))
    try {
      const client = {
        hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
        close: vi.fn(),
        acknowledgePublication: vi.fn()
      }
      const opts = {
        userDataDir: dir,
        reuseTimeoutMs: 0,
        connect: vi.fn(async () => client),
        spawn: vi.fn(() => ({ pid: 42 })),
        sleep: vi.fn(async () => {}),
        isPidAlive: () => false
      }
      const first = await findOrStartHost(opts)
      const record = join(dir, HOST_STATE_FILE),
        folder = join(dir, 'session-host'),
        list = join(folder, 'set-aside.json')
      writeFileSync(list, '[]')
      const bytes = readFileSync(record)
      const held = { record, credential: first.state.tokenFile, list }[file as 'record' | 'credential' | 'list']
      let attempts = 0
      vi.mocked(openSync).mockImplementation((...args) => {
        if (args[0] === held && (++attempts === 1 || persistent))
          throw Object.assign(new Error('transient read hold'), { code: 'EBUSY' })
        return fs.openSync(...args)
      })
      const result = findOrStartHost(opts)
      if (persistent)
        await expect(result).rejects.toMatchObject({
          name: 'SessionHostRefusal',
          message: expect.stringContaining(held)
        })
      else expect((await result).state).toEqual(first.state)
      expect(attempts).toBeGreaterThan(1)
      expect(opts.sleep).toHaveBeenCalled()
      expect(opts.spawn).toHaveBeenCalledOnce()
      expect(readFileSync(record)).toEqual(bytes)
      expect(fs.existsSync(join(folder, 'quarantine'))).toBe(false)
      expect(fs.existsSync(join(folder, 'retired'))).toBe(false)
    } finally {
      vi.mocked(openSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it.each([false, true])(
  'retries the verification read before archiving a bound record (persistent: %s)',
  async (persistent) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-verify-read-')))
    const path = join(dir, HOST_STATE_FILE),
      folder = join(dir, 'session-host')
    try {
      const options = {
        userDataDir: dir,
        spawn: vi.fn(() => ({ pid: 42 })),
        sleep: async () => {},
        connect: async () => ({
          hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
          close: vi.fn(),
          acknowledgePublication: vi.fn()
        })
      }
      const first = await findOrStartHost(options)
      const before = readFileSync(path),
        expectedRecovery = await refusedRecordTarget(dir)
      let reads = 0
      vi.mocked(openSync).mockImplementation((...args) => {
        if (args[0] === path && ++reads >= 2 && (reads === 2 || persistent))
          throw Object.assign(new Error('held just before archive'), { code: 'EBUSY' })
        return fs.openSync(...args)
      })
      const attempt = findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery })
      if (persistent) {
        await expect(attempt).rejects.toMatchObject({ code: 'identity-unknown', canStartFresh: false })
        expect(readFileSync(path)).toEqual(before)
        expect(fs.existsSync(join(folder, 'set-aside.json'))).toBe(false)
        expect(fs.existsSync(join(folder, 'quarantine'))).toBe(false)
      } else {
        expect((await attempt).state.tokenFile).not.toBe(first.state.tokenFile)
        const archive = join(folder, 'quarantine')
        expect(readFileSync(join(archive, readdirSync(archive).find((name) => name.endsWith('.json'))!))).toEqual(
          before
        )
      }
      expect(reads).toBeGreaterThanOrEqual(3)
    } finally {
      vi.mocked(openSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it.each(['answers', 'disconnects', 'recordless previous'])(
  'requires a fresh census before the restore decision (%s)',
  async (mode) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-restore-census-')))
    const folder = join(dir, 'session-host'),
      record = join(dir, HOST_STATE_FILE),
      journal = join(folder, 'restore-pending.json')
    let preparing = false,
      nextPid = 42
    const pids = new Map<string, number>()
    const census = vi.fn(async () => {
      expect(preparing).toBe(true)
      expect(fs.existsSync(journal)).toBe(false)
      if (mode !== 'answers') throw new Error('disconnected after handshake')
      return []
    })
    const options = {
      userDataDir: dir,
      spawn: () => ({ pid: nextPid++ }),
      reuseConnectTimeoutMs: 175,
      connect: async (socket: string) => {
        if (!pids.has(socket)) pids.set(socket, nextPid - 1)
        return {
          hostInfo: {
            protocol: 3 as const,
            hostPid: pids.get(socket)!,
            startedAt: 1,
            folderId: hostFolderIdentity(folder).id
          },
          request: census,
          close: vi.fn(),
          acknowledgePublication: vi.fn()
        }
      }
    }
    try {
      const first = await findOrStartHost(options)
      const current = await findOrStartHost({
        ...options,
        recovery: 'quarantine',
        expectedRecovery: await refusedRecordTarget(dir)
      })
      if (mode === 'recordless previous') rmSync(record)
      const snapshot = (): unknown => [
        fs.existsSync(record) ? readFileSync(record) : null,
        readFileSync(current.state.tokenFile),
        readFileSync(join(folder, 'set-aside.json')),
        fs
          .readdirSync(join(folder, 'quarantine'))
          .sort()
          .map((name) => readFileSync(join(folder, 'quarantine', name)))
      ]
      const before = snapshot()
      vi.mocked(openSync).mockImplementation((...args) => {
        if (typeof args[0] === 'string' && basename(args[0]).startsWith('.restore-pending.json.') && args[1] === 'wx')
          preparing = true
        return fs.openSync(...args)
      })
      const result = findOrStartHost({ ...options, recovery: { restore: first.state.tokenFile.slice(-12) } })
      if (mode === 'answers') expect((await result).state).toEqual(first.state)
      else {
        await expect(result).rejects.toMatchObject({
          name: 'SessionHostRefusal',
          canStartFresh: false,
          message: expect.stringContaining('does not answer')
        })
        expect(snapshot()).toEqual(before)
      }
      expect(census).toHaveBeenCalledExactlyOnceWith({ op: 'census' }, 175)
      expect(readdirSync(folder).filter((name) => name.includes('restore-pending'))).toEqual([])
    } finally {
      vi.mocked(openSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('uses the native real path for both the host directory and its authenticated identity', () => {
  const requested = join(tmpdir(), 'userdata', 'session-host')
  const physical = join(tmpdir(), 'UserData', 'session-host')
  const native = vi.spyOn(realpathSync, 'native').mockReturnValue(physical)
  try {
    expect(hostFolderIdentity(requested)).toEqual({
      path: physical,
      id: createHash('sha256').update(physical).digest('hex')
    })
    expect(native).toHaveBeenCalledWith(requested)
  } finally {
    native.mockRestore()
  }
})

it('rejects a multiply linked credential before open and rechecks the link count before reading', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'mc-key-links-'))
  const key = join(dir, 'token-000000000abc')
  const backup = join(dir, 'backup')
  try {
    writeFileSync(key, 'secret')
    linkSync(key, backup)
    vi.mocked(openSync).mockClear()
    vi.mocked(readSync).mockClear()
    expect(readPrivateRecord(key, 100)).toBeNull()
    expect(openSync).not.toHaveBeenCalled()

    rmSync(backup)
    vi.mocked(openSync).mockImplementationOnce((...args) => {
      const fd = fs.openSync(...args)
      linkSync(key, backup)
      return fd
    })
    expect(readPrivateRecord(key, 100)).toBeNull()
    expect(openSync).toHaveBeenCalledOnce()
    expect(readSync).not.toHaveBeenCalled()
  } finally {
    vi.mocked(openSync).mockReset()
    rmSync(dir, { recursive: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each(['record', 'list'].flatMap((file) => ['ENOSPC', 'EROFS', 'EACCES'].map((code) => ({ file, code }))))(
  'names the failed $file write and its repair for $code',
  async ({ file, code }) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-write-repair-')))
    try {
      const opts = {
        userDataDir: dir,
        spawn: vi.fn(() => ({ pid: 42 })),
        connect: async () => ({
          hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
          close: vi.fn(),
          acknowledgePublication: vi.fn()
        })
      }
      const record = join(dir, HOST_STATE_FILE)
      const folder = join(dir, 'session-host')
      const path = file === 'list' ? join(folder, 'set-aside.json') : record
      const prefix = file === 'list' ? '.set-aside.json.' : '.session-host.json.'
      const current = file === 'list' ? await findOrStartHost(opts) : null
      const expectedRecovery = current ? await refusedRecordTarget(dir) : undefined
      vi.mocked(openSync).mockImplementation((...args) => {
        if (typeof args[0] === 'string' && basename(args[0]).startsWith(prefix))
          throw Object.assign(new Error('fixture write failure'), { code })
        return fs.openSync(...args)
      })
      const attempt = findOrStartHost({
        ...opts,
        ...(current ? { recovery: 'quarantine' as const, expectedRecovery } : {})
      })
      const repair = { ENOSPC: /free.*space/i, EROFS: /read.only/i, EACCES: /permission/i }[code]
      await expect(attempt).rejects.toMatchObject({
        name: 'SessionHostRefusal',
        canStartFresh: false,
        recordPath: record,
        cause: expect.objectContaining({ code }),
        message: expect.stringContaining(path)
      })
      await expect(attempt).rejects.toThrow(/write/i)
      await expect(attempt).rejects.toThrow(repair)
      await expect(attempt).rejects.not.toThrow(/moving it aside|known copy/i)
      expect(fs.existsSync(join(folder, 'quarantine'))).toBe(false)
      if (current) expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual(current.state)
      else expect(fs.existsSync(record)).toBe(false)
    } finally {
      vi.mocked(openSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('retains the typed write refusal if closing a published staged record reports a write error', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'mc-record-close-'))
  const path = join(dir, HOST_STATE_FILE)
  const state = { pid: 42, startedAt: 1, tokenFile: 'key', socket: 'socket' }
  try {
    vi.mocked(closeSync).mockImplementationOnce((fd) => {
      fs.closeSync(fd)
      throw Object.assign(new Error('write error on close'), { code: 'ENOSPC' })
    })
    expect(() => writeHostState(path, state)).toThrow(
      expect.objectContaining({
        name: 'SessionHostRefusal',
        recordPath: path,
        message: expect.stringContaining('Free disk space'),
        cause: expect.objectContaining({ code: 'ENOSPC' })
      })
    )
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(state)
  } finally {
    vi.mocked(closeSync).mockReset()
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it('flushes the file and its parent before and after publishing the record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-record-write-'))
  const path = join(dir, HOST_STATE_FILE)
  const state = { pid: 42, startedAt: 100, tokenFile: 'token', socket: 'endpoint' }
  const stages: string[] = []
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  try {
    writeFileSync(path, 'previous')
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      const kind = fstatSync(fd).isDirectory() ? 'directory' : 'file'
      const visible = readFileSync(path, 'utf8') === 'previous' ? 'before' : 'after'
      stages.push(kind + ' ' + visible)
      fs.fsyncSync(fd)
    })
    writeHostState(path, state)
    expect(stages).toEqual(['file before', 'directory before', 'file after', 'directory after'])
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(state)
    expect(readdirSync(dir)).toEqual([HOST_STATE_FILE])
  } finally {
    vi.mocked(fsyncSync).mockReset()
    rmSync(dir, { recursive: true })
  }
})

it('flushes the private key before spawning and the archive directory after moving the record and key', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = fs.realpathSync(mkdtempSync(join(tmpdir(), 'mc-record-flush-')))
  const folder = join(dir, 'session-host')
  const flushes: string[] = []
  try {
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      const file = fs.fstatSync(fd)
      const entry = [
        dir,
        ...readdirSync(dir, { recursive: true, encoding: 'utf8' }).map((name) => join(dir, name))
      ].find((name) => {
        const stat = fs.lstatSync(name)
        return stat.dev === file.dev && stat.ino === file.ino
      })
      if (entry) flushes.push(relative(dir, entry))
      fs.fsyncSync(fd)
    })
    let oldSocket = ''
    const options = {
      userDataDir: dir,
      isPidAlive: () => false,
      spawn: () => {
        flushes.push('spawn')
        return { pid: 42 }
      },
      connect: async (socket: string) => {
        if (socket === oldSocket) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return {
          hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
          close: vi.fn(),
          acknowledgePublication: vi.fn().mockResolvedValue(undefined)
        }
      }
    }
    const first = await findOrStartHost(options)
    oldSocket = first.state.socket
    expect(flushes.slice(0, flushes.indexOf('spawn'))).toEqual([
      relative(dir, first.state.tokenFile),
      relative(dir, folder)
    ])
    flushes.length = 0
    await findOrStartHost(options)
    expect(flushes).toContain(join('session-host', 'retired'))
    flushes.length = 0
    await findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery: await refusedRecordTarget(dir) })
    expect(flushes).toContain(join('session-host', 'quarantine'))
  } finally {
    vi.mocked(fsyncSync).mockReset()
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

it('requires all four list flushes before the first archive move', async () => {
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const dir = fs.realpathSync(mkdtempSync(join(tmpdir(), 'mc-list-flush-')))
  const folder = join(dir, 'session-host')
  const path = join(dir, HOST_STATE_FILE)
  const list = join(folder, 'set-aside.json')
  const id = '000000000123'
  const tokenFile = join(folder, 'token-' + id)
  const record = JSON.stringify({ socket: join(dir, id + '.s'), tokenFile, pid: 42, startedAt: 1 })
  try {
    fs.mkdirSync(folder)
    writeFileSync(path, record)
    writeFileSync(tokenFile, 'original')
    const stages: string[] = []
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      const step = (fstatSync(fd).isDirectory() ? 'directory' : 'file') + (fs.existsSync(list) ? ' after' : ' before')
      stages.push(step)
      expect(readFileSync(path, 'utf8')).toBe(record)
      expect(readFileSync(tokenFile, 'utf8')).toBe('original')
      if (step === 'directory after') throw new Error('last list flush failed')
      fs.fsyncSync(fd)
    })
    const spawn = vi.fn(() => {
      throw new Error('unexpected spawn')
    })
    await expect(
      findOrStartHost({
        userDataDir: dir,
        recovery: 'quarantine',
        expectedRecovery: await refusedRecordTarget(dir),
        spawn
      })
    ).rejects.toMatchObject({
      code: 'restore-committed-pending',
      canStartFresh: false,
      message: expect.stringContaining('restore:' + id)
    })
    expect(spawn).not.toHaveBeenCalled()
    expect(stages).toEqual([
      'file before',
      'directory before',
      ...Array.from({ length: 4 }, () => ['file after', 'directory after']).flat()
    ])
    expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([id])
    expect(fs.existsSync(join(folder, 'quarantine'))).toBe(false)
  } finally {
    vi.mocked(fsyncSync).mockReset()
    rmSync(dir, { recursive: true, maxRetries: 20, retryDelay: 50 })
  }
})

it.each(['missing', 'directory', 'hard link', 'empty', 'blank', 'wrong bytes', 'oversized', 'read denied', 'valid'])(
  'validates a restore credential before changing eligibility (%s)',
  async (kind) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-key-restore-')))
    const folder = join(dir, 'session-host')
    const id = '000000000123'
    const other = '000000000456'
    const key = join(folder, 'token-' + id)
    const list = join(folder, 'set-aside.json')
    const original = JSON.stringify([id, other], null, 2)
    const connect = vi.fn(async () => ({
      hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1, folderId: hostFolderIdentity(folder).id },
      request: vi.fn(async () => []),
      close: vi.fn(),
      acknowledgePublication: vi.fn()
    }))
    const options = { userDataDir: dir, connect, spawn: vi.fn(() => ({ pid: 42 })) }
    try {
      const active = await findOrStartHost(options)
      writeFileSync(list, original)
      if (kind === 'directory') fs.mkdirSync(key)
      else if (kind !== 'missing') {
        const bytes: Record<string, string> = {
          empty: '',
          blank: '  \n',
          'wrong bytes': 'x'.repeat(64),
          oversized: 'a'.repeat(128)
        }
        writeFileSync(key, bytes[kind] ?? 'b'.repeat(64))
      }
      if (kind === 'hard link') linkSync(key, join(dir, 'backup'))
      if (kind === 'read denied')
        vi.mocked(openSync).mockImplementation((...args) => {
          if (args[0] === key) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' })
          return fs.openSync(...args)
        })
      connect.mockClear()
      const attempt = findOrStartHost({ ...options, recovery: { restore: id } })
      if (kind === 'valid') {
        expect((await attempt).state.tokenFile).toBe(key)
        expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([other, active.state.tokenFile.slice(-12)].sort())
      } else {
        await expect(attempt).rejects.toMatchObject({
          code: 'credential-unusable',
          canStartFresh: false,
          message: expect.stringContaining(key)
        })
        expect(readFileSync(list, 'utf8')).toBe(original)
        expect(connect).not.toHaveBeenCalled()
      }
      expect(options.spawn).toHaveBeenCalledOnce()
      expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toMatchObject(
        kind === 'valid' ? { tokenFile: key } : active.state
      )
    } finally {
      vi.mocked(openSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('cleans up only the key it created if a flush fails before spawn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-key-flush-'))
  const path = join(dir, 'token-new')
  try {
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('key flush failed'), { code: 'ENOENT' })
    })
    await expect(writeHostCredential(path, 'first', async () => {})).rejects.toThrow('key flush failed')
    expect(readdirSync(dir)).toEqual([])
    writeFileSync(path, 'existing')
    await expect(writeHostCredential(path, 'second', async () => {})).rejects.toThrow(/EEXIST/)
    expect(readFileSync(path, 'utf8')).toBe('existing')
  } finally {
    vi.mocked(fsyncSync).mockReset()
    rmSync(dir, { recursive: true })
  }
})

const busy = (what: string): NodeJS.ErrnoException => Object.assign(new Error(what + ' held'), { code: 'EBUSY' })

it.each([
  ['the key flush', 1],
  ['the folder flush', 2]
])('writes the key when %s is held once', async (_what, call) => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-key-held-'))
  const path = join(dir, 'token-new')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  let calls = 0
  vi.mocked(fsyncSync).mockImplementation((fd) => {
    if (++calls === call) throw busy('fsync')
    return fs.fsyncSync(fd)
  })
  try {
    await writeHostCredential(path, 'secret', async () => {})
    expect(readFileSync(path, 'utf8')).toBe('secret')
    expect(calls).toBe(3)
  } finally {
    vi.mocked(fsyncSync).mockReset()
    rmSync(dir, { recursive: true })
  }
})

it('keeps the flush failure as the cause when the half-written key cannot be removed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-key-held-cleanup-'))
  const path = join(dir, 'token-new')
  vi.mocked(fsyncSync).mockImplementation(() => {
    throw busy('fsync')
  })
  vi.mocked(rmSync).mockImplementation(() => {
    throw busy('rm')
  })
  try {
    await expect(writeHostCredential(path, 'secret', async () => {})).rejects.toThrow('fsync held')
  } finally {
    vi.mocked(fsyncSync).mockReset()
    vi.mocked(rmSync).mockReset()
    rmSync(dir, { recursive: true })
  }
})

it.each([false, true])(
  'a held key or folder flush before spawn completes or is the typed write refusal with the dialog (persistent: %s)',
  async (persistent) => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const { asHostRefusal, hostRecoveryDialog } = await import('../boot/hostRecovery')
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-key-held-start-')))
    let armed = false
    let holds = 0
    vi.mocked(openSync).mockImplementation((...args) => {
      if (/token-[0-9a-f]{12}$/.test(String(args[0])) && args[1] === 'wx') armed = true
      return fs.openSync(...args)
    })
    let afterKey = 0
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (armed && ++afterKey >= 2 && (persistent || afterKey === 2)) {
        holds++
        throw busy('folder flush')
      }
      return fs.fsyncSync(fd)
    })
    const spawn = vi.fn(() => ({ pid: 42 }))
    try {
      const attempt = findOrStartHost({
        userDataDir: dir,
        reuseTimeoutMs: 0,
        connect: vi.fn(async () => ({
          hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
          close: vi.fn(),
          acknowledgePublication: vi.fn()
        })),
        spawn,
        sleep: vi.fn(async () => {}),
        isPidAlive: () => false
      })
      if (!persistent) {
        await attempt
        expect(holds).toBe(1)
        expect(spawn).toHaveBeenCalledOnce()
        return
      }
      const error = await attempt.catch((e: unknown) => e)
      expect(holds).toBe(3)
      expect(spawn).not.toHaveBeenCalled()
      const refusal = asHostRefusal(error)
      expect(refusal).toMatchObject({ code: 'archive-unavailable', canStartFresh: false })
      expect(refusal!.message).toMatch(/Could not write .*token-[0-9a-f]{12}\. Check write access and retry\. EBUSY/)
      expect(hostRecoveryDialog(refusal!, '/log').buttons).toEqual(['Retry', 'Quit'])
      expect(readdirSync(join(dir, 'session-host')).filter((f) => f.startsWith('token-'))).toEqual([])
    } finally {
      vi.mocked(openSync).mockReset()
      vi.mocked(fsyncSync).mockReset()
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  }
)

it('creates the key when its exclusive open is held once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-key-open-held-'))
  const path = join(dir, 'token-new')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  let opens = 0
  vi.mocked(openSync).mockImplementation((...args) => {
    if (args[0] === path && ++opens === 1) throw busy('open')
    return fs.openSync(...args)
  })
  try {
    await writeHostCredential(path, 'secret', async () => {})
    expect(readFileSync(path, 'utf8')).toBe('secret')
    expect(opens).toBe(2)
  } finally {
    vi.mocked(openSync).mockReset()
    rmSync(dir, { recursive: true })
  }
})

describe('retiring a dead record', () => {
  async function deadPrior(): Promise<{ dir: string; id: string; options: Parameters<typeof findOrStartHost>[0] }> {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'mc-retire-')))
    let oldSocket = ''
    const options = {
      userDataDir: dir,
      isPidAlive: () => false,
      sleep: async () => {},
      spawn: () => ({ pid: 42 }),
      connect: async (socket: string) => {
        if (socket === oldSocket) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return {
          hostInfo: { protocol: 3 as const, hostPid: 42, startedAt: 1 },
          close: vi.fn(),
          acknowledgePublication: vi.fn().mockResolvedValue(undefined),
          cancelPublication: vi.fn(async () => {})
        }
      }
    }
    const first = await findOrStartHost(options)
    oldSocket = first.state.socket
    return { dir, id: basename(first.state.tokenFile).slice(6), options }
  }
  const archived = (dir: string, area: string): string[] => readdirSync(join(dir, 'session-host', area)).sort()
  const listed = (dir: string): string[] => {
    try {
      return JSON.parse(readFileSync(join(dir, 'session-host', 'set-aside.json'), 'utf8'))
    } catch {
      return []
    }
  }

  it('retires it when the list rename is held once (probe 6a)', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const { dir, id, options } = await deadPrior()
    let holds = 0
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (String(to).endsWith('set-aside.json') && ++holds === 1) throw busy('list rename')
      return fs.renameSync(from, to)
    })
    try {
      const next = await findOrStartHost(options)
      expect(next.reused).toBe(false)
      expect(holds).toBe(2)
      expect(listed(dir)).toEqual([id])
      expect(archived(dir, 'retired')).toEqual([id + '.json', id + '.key'])
    } finally {
      vi.mocked(renameSync).mockReset()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('undoes its list change when the move to retired/ fails for good, so the next start retires it (probe 6b)', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const { dir, id, options } = await deadPrior()
    let holds = 0
    vi.mocked(renameSync).mockImplementation((from, to) => {
      if (String(to).includes(join('session-host', 'retired'))) {
        holds++
        throw busy('archive move')
      }
      return fs.renameSync(from, to)
    })
    try {
      await expect(findOrStartHost(options)).rejects.toMatchObject({ code: 'archive-unavailable' })
      expect(holds).toBe(3)
      expect(listed(dir)).toEqual([])
      vi.mocked(renameSync).mockReset()
      const next = await findOrStartHost(options)
      expect(next.reused).toBe(false)
      expect(archived(dir, 'retired')).toEqual([id + '.json', id + '.key'])
      expect(fs.existsSync(join(dir, 'session-host', 'quarantine'))).toBe(false)
    } finally {
      vi.mocked(renameSync).mockReset()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('undoes its list change when the list flush after its rename fails for good, so the next start retires it', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    const { dir, id, options } = await deadPrior()
    let renamed = false,
      failures = 0
    vi.mocked(renameSync).mockImplementation((from, to) => {
      fs.renameSync(from, to)
      if (String(to).endsWith('set-aside.json') && failures < 3) renamed = true
    })
    vi.mocked(fsyncSync).mockImplementation((fd) => {
      if (renamed) {
        renamed = false
        failures++
        throw busy('list flush')
      }
      return fs.fsyncSync(fd)
    })
    try {
      await expect(findOrStartHost(options)).rejects.toMatchObject({ code: 'archive-unavailable' })
      expect(failures).toBe(3)
      expect(listed(dir)).toEqual([])
      vi.mocked(renameSync).mockReset()
      vi.mocked(fsyncSync).mockReset()
      const next = await findOrStartHost(options)
      expect(next.reused).toBe(false)
      expect(archived(dir, 'retired')).toEqual([id + '.json', id + '.key'])
      expect(fs.existsSync(join(dir, 'session-host', 'quarantine'))).toBe(false)
    } finally {
      vi.mocked(renameSync).mockReset()
      vi.mocked(fsyncSync).mockReset()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
