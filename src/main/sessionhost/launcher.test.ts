/**
 * Unit tests (injected spawn/connect) and real-process integration tests for
 * `src/main/sessionhost/launcher.ts`. Runs on every platform, Windows included.
 */
import { launchCheckingRefusals as findOrStartHost, refusedRecordTarget } from './fixtures/refusedRecordTarget'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { EventEmitter, once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { HostHandshake } from './auth'
import { channel } from 'node:diagnostics_channel'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  utimesSync
} from 'node:fs'
import { killTestHost, removeHostTestDirectory, waitForTestProcessExit } from './fixtures/teardown'
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { buildTestHost, testHostOwner } from './fixtures/buildTestHost'
import { DEFAULT_SCROLLBACK, PROTOCOL_VERSION, type HostInfo } from '@shared/sessionhost/protocol'
import * as windowsHost from './windowsHost'
import * as recordFiles from './hostRecord'
import { writePrivateFile } from '../files/writePrivateFile'
import { posixShellQuote } from '@shared/launch/posix'
import { createHostTmuxApi } from '../sessions/hostTmuxApi'
import { SessionClient } from './client'
import { inspectRecordedHost } from './processIdentity'
import {
  HOST_STATE_FILE,
  SessionHostRefusal,
  allocateHostSocketPath,
  resolveHostEntryPath,
  type HostState,
  type FindOrStartHostResult,
  type LauncherChild,
  type LauncherClient
} from './launcher'

class FakeChild extends EventEmitter implements LauncherChild {
  pid = 43210
  unref = vi.fn()
  kill = vi.fn(() => true)
}

function makeFakeClient(info: HostInfo): LauncherClient & { close: ReturnType<typeof vi.fn<() => void>> } {
  return { acknowledgePublication: async () => {}, hostInfo: info, close: vi.fn<() => void>() }
}

function retiredKey(state: HostState): string {
  return join(dirname(state.tokenFile), 'retired', basename(state.tokenFile).slice(6) + '.key')
}

describe('session host launcher (unit)', () => {
  let dir: string

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'mc-launcher-unit-')))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  })

  it.each(['restore-pending.json', 'restore-abandoning.json', 'restore-operator-abandoning.json'])(
    'names the unsafe journal and its repair (%s)',
    async (marker) => {
      const folder = join(dir, 'session-host')
      mkdirSync(folder)
      const file = join(folder, marker)
      const outside = join(dir, 'outside')
      writePrivateFile(outside, 'untouched')
      const plan = {
        id: 'aaaaaaaaaaaa',
        folderId: '0'.repeat(64),
        recordHash: '1'.repeat(64),
        keyHash: '2'.repeat(64),
        socketHash: '3'.repeat(64),
        pid: 22,
        startedAt: 1,
        source: { area: 'quarantine', stem: '../../outside' },
        previous: null,
        moveKey: true,
        moveRecord: true
      }
      writePrivateFile(file, JSON.stringify(plan))
      const result = await findOrStartHost({ userDataDir: dir }).catch((error: unknown) => error)
      expect(result).toBeInstanceOf(SessionHostRefusal)
      expect(result).toMatchObject({
        code: 'archive-unavailable',
        canStartFresh: false,
        message: expect.stringContaining(file)
      })
      expect((result as Error).message).toMatch(/remov.*leaves files where they are.*does not roll back/i)
      expect(readFileSync(outside, 'utf8')).toBe('untouched')
      expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(plan))
    }
  )

  it('starts a detached hidden ELECTRON_RUN_AS_NODE host, writes private token + state, and reuses when identity matches', async () => {
    const fakeChild = new FakeChild()
    const spawnCalls: Array<{ cmd: string; args: string[]; opts: Record<string, unknown> }> = []
    const hostInfo: HostInfo = { protocol: PROTOCOL_VERSION, hostPid: 43210, startedAt: 1700000000123 }
    const firstClient = makeFakeClient(hostInfo)
    const reusedClient = makeFakeClient(hostInfo)

    let connectAttempt = 0
    const connect = vi.fn(async () => {
      connectAttempt++
      if (connectAttempt === 1) throw new Error('ENOENT')
      if (connectAttempt === 2) return firstClient
      return reusedClient
    })

    let seq = 0
    const randomHex = (bytes: number): string => String(++seq).padStart(bytes * 2, 'a')

    const started = await findOrStartHost({
      userDataDir: dir,
      entryPath: '/app/out/main/sessionhost.js',
      execPath: '/app/Vibechemy',
      scrollback: 12000,
      platform: 'win32',
      env: { PATH: '/usr/bin' },
      randomHex,
      connect,
      sleep: async () => {},
      isPidAlive: () => true,
      spawn: (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts: opts as Record<string, unknown> })
        return fakeChild
      }
    })

    expect(started.reused).toBe(false)
    expect(started.client).toBe(firstClient)
    expect(started.state).toEqual({
      socket: `\\\\.\\pipe\\vc-host-${'a'.repeat(11)}1`,
      tokenFile: join(dir, 'session-host', `token-${'a'.repeat(11)}1`),
      pid: 43210,
      startedAt: 1700000000123
    })
    expect(spawnCalls).toHaveLength(1)
    expect(spawnCalls[0].cmd).toBe('/app/Vibechemy')
    expect(spawnCalls[0].args).toEqual([
      '/app/out/main/sessionhost.js',
      '--socket',
      started.state.socket,
      '--token-file',
      started.state.tokenFile,
      '--log',
      join(dir, 'session-host', 'host.log'),
      '--scrollback',
      '12000',
      '--publication-ms',
      '15000'
    ])
    expect(spawnCalls[0].opts).toMatchObject({
      cwd: homedir(),
      detached: true,
      windowsHide: true,
      env: { PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }
    })
    // No inherited stdio: stdin/stdout ignored, stderr ignored or redirected to a private startup file fd.
    const stdio = spawnCalls[0].opts.stdio
    expect(stdio === 'ignore' || (Array.isArray(stdio) && stdio[0] === 'ignore' && stdio[1] === 'ignore')).toBe(true)
    expect(fakeChild.unref).toHaveBeenCalledOnce()

    // Token and state files were written privately.
    expect(readFileSync(started.state.tokenFile, 'utf8')).toBe(`${'a'.repeat(63)}2`)
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(started.state)
    if (process.platform !== 'win32') {
      expect(lstatSync(started.state.tokenFile).mode & 0o777).toBe(0o600)
      expect(lstatSync(join(dir, HOST_STATE_FILE)).mode & 0o777).toBe(0o600)
    }

    // Second call finds the existing host, verifies pid + startedAt, and does NOT spawn.
    const second = await findOrStartHost({
      userDataDir: dir,
      entryPath: '/app/out/main/sessionhost.js',
      execPath: '/app/Vibechemy',
      platform: 'win32',
      connect,
      isPidAlive: () => true,
      spawn: () => {
        throw new Error('should not spawn when reusing')
      }
    })
    expect(second.reused).toBe(true)
    expect(second.client).toBe(reusedClient)
    expect(second.state).toEqual(started.state)
  })

  it('adopts an authenticated host that proves our token under another pid or startedAt and rewrites state', async () => {
    const oldToken = join(dir, 'session-host', 'token-000000000aaa')
    mkdirSync(join(dir, 'session-host'), { recursive: true })
    writePrivateFile(oldToken, 'shared-secret')
    const staleState: HostState = {
      socket: '\\\\.\\pipe\\vc-host-000000000aaa',
      tokenFile: oldToken,
      pid: 1111,
      startedAt: 1000
    }
    writePrivateFile(join(dir, HOST_STATE_FILE), JSON.stringify(staleState))

    const adoptedClient = makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 2222, startedAt: 9999 })
    const result = await findOrStartHost({
      userDataDir: dir,
      entryPath: '/app/out/main/sessionhost.js',
      platform: 'win32',
      isPidAlive: () => false,
      connect: async () => adoptedClient,
      spawn: () => {
        throw new Error('must adopt authenticated host instead of spawning a second one')
      }
    })

    expect(adoptedClient.close).not.toHaveBeenCalled()
    expect(result.reused).toBe(true)
    expect(result.client).toBe(adoptedClient)
    expect(result.state).toEqual({
      socket: staleState.socket,
      tokenFile: oldToken,
      pid: 2222,
      startedAt: 9999
    })
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(result.state)
    expect(existsSync(oldToken)).toBe(true)
  })

  it('never abandons a live pid on reuse failure: retries with backoff, keeps token and state, and reports unverified identity', async () => {
    const tokenFile = join(dir, 'session-host', 'token-000000000bbb')
    mkdirSync(join(dir, 'session-host'), { recursive: true })
    writePrivateFile(tokenFile, 'live-secret')
    const state: HostState = {
      socket: '\\\\.\\pipe\\vc-host-000000000bbb',
      tokenFile,
      pid: 77777,
      startedAt: 1700000000000
    }
    writePrivateFile(join(dir, HOST_STATE_FILE), JSON.stringify(state))

    let clock = 0
    let attempts = 0
    const spawn = vi.fn(() => {
      throw new Error('must never spawn while existing host pid is alive')
    })

    await expect(
      findOrStartHost({
        userDataDir: dir,
        entryPath: '/app/out/main/sessionhost.js',
        platform: 'win32',
        reuseTimeoutMs: 30_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        isPidAlive: (pid) => pid === 77777,
        inspectProcess: async () => 'unknown',
        connect: async () => {
          attempts++
          throw new Error('Session host authentication timed out')
        },
        spawn
      })
    ).rejects.toThrow(/^Could not verify the recorded session host\..*preserved\.$/s)

    expect(attempts).toBeGreaterThan(2)
    expect(clock).toBeGreaterThanOrEqual(30_000)
    expect(spawn).not.toHaveBeenCalled()
    expect(existsSync(tokenFile)).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(state)
  })

  function localGeneration(dataDir = dir): HostState {
    const hostDir = join(dataDir, 'session-host')
    mkdirSync(hostDir)
    const id = randomUUID().replaceAll('-', '').slice(0, 12)
    const state = {
      socket: allocateHostSocketPath(dataDir, id, process.platform),
      tokenFile: join(hostDir, `token-${id}`),
      pid: 32,
      startedAt: 100
    }
    writePrivateFile(state.tokenFile, 'original')
    writePrivateFile(join(dataDir, HOST_STATE_FILE), JSON.stringify(state))
    return state
  }

  it('adopts a protocol v3 host that predates publication acknowledgement', async () => {
    const state = localGeneration()
    const requests: string[] = []
    let connection: Socket | undefined
    const server = createServer((socket) => {
      connection = socket
      socket.on('error', () => socket.destroy())
      // Previous v3 hello has no pending flag. Its command schema rejects the later operation.
      const handshake = new HostHandshake('original', { protocol: 3, hostPid: state.pid, startedAt: state.startedAt })
      createInterface({ input: socket }).on('line', (line) => {
        const message = JSON.parse(line)
        if (!handshake.authenticated) {
          socket.write(JSON.stringify(handshake.accept(message)) + '\n')
          return
        }
        requests.push(message.op)
        const reply = message.op === 'census' ? { ok: true, result: [] } : { ok: false, error: 'Invalid request' }
        socket.write(JSON.stringify({ id: message.id, ...reply }) + '\n')
      })
    })
    server.listen(state.socket)
    await once(server, 'listening')
    let client: SessionClient | undefined
    try {
      const adopted = await findOrStartHost({ userDataDir: dir })
      client = adopted.client
      expect(adopted.reused).toBe(true)
      expect(adopted.state).toEqual(state)
      expect(await client.request({ op: 'census' })).toEqual([])
      expect(requests).toEqual(['census'])
      await expect(client.acknowledgePublication()).rejects.toThrow('Invalid request')
      rmSync(join(dir, HOST_STATE_FILE))
      await expect(
        findOrStartHost({ userDataDir: dir, reuseTimeoutMs: 50 }).then((result) => {
          result.client.close()
          return result.reused
        })
      ).rejects.toMatchObject({ code: 'identity-unknown' })
      expect(existsSync(join(dir, HOST_STATE_FILE))).toBe(false)
    } finally {
      client?.close()
      connection?.destroy()
      await new Promise<void>((done) => server.close(() => done()))
    }
  })

  it.each(['', '{"socket":', '\0'.repeat(12)])(
    'quarantines unreadable bytes and boots when no host authenticates (%j)',
    async (raw) => {
      const path = join(dir, HOST_STATE_FILE)
      writeFileSync(path, raw)
      const result = await findOrStartHost({
        userDataDir: dir,
        spawn: () => new FakeChild(),
        connect: async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 55, startedAt: 1 })
      })
      expect(result.reused).toBe(false)
      const quarantine = join(dir, 'session-host', 'quarantine')
      const files = readdirSync(quarantine)
      expect(files).toHaveLength(1)
      expect(readFileSync(join(quarantine, files[0]), 'utf8')).toBe(raw)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(result.state)
    }
  )

  it.each([
    { record: false, folderId: 'f'.repeat(64), reason: /another data folder/i },
    { record: true, folderId: 'f'.repeat(64), reason: /another data folder/i },
    { record: false, folderId: undefined, reason: /did not prove its data folder/i }
  ])('preserves the first folder proof without retrying (record: $record, folder: $folderId)', async (row) => {
    const state = localGeneration()
    const path = join(dir, HOST_STATE_FILE)
    if (!row.record) rmSync(path)
    const peer = makeFakeClient({
      protocol: PROTOCOL_VERSION,
      hostPid: state.pid,
      startedAt: state.startedAt,
      folderId: row.folderId
    })
    const connect = vi.fn(async (socket: string) => {
      if (socket !== state.socket) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      if (peer.close.mock.calls.length) throw new Error('Session host authentication timed out')
      return peer
    })
    let elapsed = 0
    const sleep = vi.fn(async (ms: number) => {
      elapsed += ms
    })
    const spawn = vi.fn(() => new FakeChild())
    const refusal = await findOrStartHost({ userDataDir: dir, connect, spawn, sleep, now: () => elapsed }).catch(
      (error: SessionHostRefusal) => error
    )
    expect(refusal).toMatchObject({ code: 'identity-unknown', recoveryTarget: expect.any(String) })
    if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected a refusal')
    expect(refusal.message).toMatch(row.reason)
    expect(refusal.message).toContain(state.tokenFile)
    expect(connect.mock.calls.filter(([socket]) => socket === state.socket)).toHaveLength(1)
    expect(peer.close).toHaveBeenCalledOnce()
    expect(sleep).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
    expect(readFileSync(state.tokenFile, 'utf8')).toBe('original')
    expect(existsSync(path)).toBe(row.record)
  })

  it('rechecks a recordless fresh choice after a second launcher publishes a host that then exits', async () => {
    const folder = join(dir, 'session-host')
    mkdirSync(folder)
    const id = '123456789abc'
    writePrivateFile(join(folder, 'token-' + id), 'silent host')
    let silent = true
    let deadSocket = ''
    const spawn = vi.fn(() => new FakeChild())
    const options = {
      userDataDir: dir,
      reuseTimeoutMs: 0,
      isPidAlive: () => false,
      spawn,
      connect: async (socket: string, token: string) => {
        if (token === 'silent host' && silent) throw new Error('handshake timed out')
        if (token === 'silent host' || socket === deadSocket) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 42, startedAt: 100 })
      }
    }
    const shown = await findOrStartHost(options).catch((e: SessionHostRefusal) => e)
    if (!(shown instanceof SessionHostRefusal) || !shown.recoveryTarget) throw new Error('expected a bound refusal')
    silent = false
    const second = await findOrStartHost(options)
    expect(second.reused).toBe(false)
    deadSocket = second.state.socket
    silent = true
    const choice = { ...options, recovery: 'quarantine' as const, expectedRecovery: shown.recoveryTarget }
    const refreshed = await findOrStartHost(choice).catch((e: SessionHostRefusal) => e)
    expect(refreshed).toMatchObject({ code: 'identity-unknown', canStartFresh: true })
    expect(spawn).toHaveBeenCalledOnce()
    expect(JSON.parse(readFileSync(join(folder, 'set-aside.json'), 'utf8'))).toEqual([
      basename(second.state.tokenFile).slice(6)
    ])
    if (!(refreshed instanceof SessionHostRefusal)) throw new Error('expected the current refusal')
    expect((await findOrStartHost({ ...choice, expectedRecovery: refreshed.recoveryTarget })).reused).toBe(false)
    expect(JSON.parse(readFileSync(join(folder, 'set-aside.json'), 'utf8'))).toContain(id)
  })

  it.each(['answers', 'is inconclusive', 'stays absent'])(
    'confirms a missing discovery endpoint that %s',
    async (condition) => {
      const state = localGeneration()
      rmSync(join(dir, HOST_STATE_FILE))
      const sleep = vi.fn(async () => {})
      const spawn = vi.fn(() => new FakeChild())
      const candidate = makeFakeClient({
        protocol: PROTOCOL_VERSION,
        hostPid: 42,
        startedAt: 10,
        folderId: recordFiles.hostFolderId(dirname(state.tokenFile))
      })
      let probes = 0
      const start = findOrStartHost({
        userDataDir: dir,
        spawn,
        sleep,
        reuseTimeoutMs: 0,
        connect: async (socket) => {
          if (socket === state.socket) {
            if (++probes === 1 || condition === 'stays absent')
              throw Object.assign(new Error('gone'), { code: 'ENOENT' })
            if (condition === 'is inconclusive') throw new Error('timed out')
          }
          return candidate
        }
      })
      if (condition === 'is inconclusive') await expect(start).rejects.toMatchObject({ code: 'identity-unknown' })
      else expect((await start).reused).toBe(condition === 'answers')
      expect(probes).toBe(2)
      expect(sleep).toHaveBeenCalledWith(100)
      expect(spawn).toHaveBeenCalledTimes(condition === 'stays absent' ? 1 : 0)
    }
  )

  it('gives a later discovery batch its own handshake budget after an earlier candidate stalls', async () => {
    const folder = join(dir, 'session-host')
    mkdirSync(folder)
    const ids = Array.from({ length: 33 }, (_, n) => n.toString(16).padStart(12, '0'))
    for (const [i, id] of ids.entries()) {
      const key = join(folder, 'token-' + id)
      writePrivateFile(key, id)
      utimesSync(key, 2000 - i, 2000 - i)
    }
    let clock = 0
    const budgets: number[] = []
    const live = makeFakeClient({
      protocol: PROTOCOL_VERSION,
      hostPid: 42,
      startedAt: 100,
      folderId: recordFiles.hostFolderId(folder)
    })
    await expect(
      findOrStartHost({
        userDataDir: dir,
        platform: 'win32',
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        reuseTimeoutMs: 300,
        reuseConnectTimeoutMs: 100,
        connect: async (_address, token, budget) => {
          if (token === ids[0]) throw new Error('paused')
          if (token === ids[32]) {
            budgets.push(budget!)
            if (budget! < 5) throw new Error('healthy peer needs five ms')
            return live
          }
          throw Object.assign(new Error('absent'), { code: 'ENOENT' })
        }
      })
    ).rejects.toMatchObject({ code: 'identity-unknown' })
    expect(budgets).toEqual([100])
    expect(live.close).toHaveBeenCalledOnce()
  })

  it('discovers the oldest live generation behind 17 newer absent endpoints', async () => {
    const hostDir = join(dir, 'session-host')
    mkdirSync(hostDir)
    const ids = Array.from({ length: 18 }, (_, n) => (n + 1).toString(16).padStart(12, '0'))
    ids.forEach((id, i) => {
      const path = join(hostDir, `token-${id}`)
      writeFileSync(path, id)
      utimesSync(path, 1000 + i, 1000 + i)
    })
    writeFileSync(join(hostDir, 'token-not-a-generation'), 'invalid')
    const tried: string[] = []
    const live = makeFakeClient({
      protocol: PROTOCOL_VERSION,
      hostPid: 42,
      startedAt: 100,
      folderId: recordFiles.hostFolderId(hostDir)
    })
    const result = await findOrStartHost({
      userDataDir: dir,
      platform: 'win32',
      spawn: () => new FakeChild(),
      connect: async (socket, token) => {
        if (!ids.includes(token)) throw new Error('unexpected fresh generation')
        expect(socket).toBe(allocateHostSocketPath(dir, token, 'win32'))
        tried.push(token)
        if (token === ids[0]) return live
        throw Object.assign(new Error('absent'), { code: 'ENOENT' })
      },
      startupTimeoutMs: 10
    })
    expect(tried).toEqual([...ids.slice().reverse(), ...ids.slice(1).reverse()])
    expect(result.reused).toBe(true)
    expect(result.client).toBe(live)
    expect(readdirSync(hostDir).filter((name) => name.startsWith('token-'))).toHaveLength(19)
  })

  it.each([true, false])(
    'retries inconclusive discovery alongside an authenticated generation (recovers: %s)',
    async (recovers) => {
      const hostDir = join(dir, 'session-host')
      mkdirSync(hostDir)
      writePrivateFile(join(hostDir, 'token-111111111111'), 'answered')
      writePrivateFile(join(hostDir, 'token-222222222222'), 'uncertain')
      const live = makeFakeClient({
        protocol: PROTOCOL_VERSION,
        hostPid: 42,
        startedAt: 100,
        folderId: recordFiles.hostFolderId(hostDir)
      })
      const spawn = vi.fn(() => new FakeChild())
      let elapsed = 0
      const delays: number[] = []
      const attempt = findOrStartHost({
        userDataDir: dir,
        platform: 'win32',
        spawn,
        now: () => elapsed,
        reuseTimeoutMs: 350,
        sleep: async (ms) => {
          delays.push(ms)
          elapsed += ms
        },
        connect: async (_socket, token) => {
          if (token === 'answered') return live
          if (recovers && elapsed >= 300) throw Object.assign(new Error('gone'), { code: 'ECONNREFUSED' })
          throw new Error('Invalid host proof for token')
        }
      })
      if (recovers) {
        expect((await attempt).client).toBe(live)
        expect(delays).toEqual([100, 200, 100])
      } else {
        await expect(attempt).rejects.toMatchObject({
          code: 'identity-unknown',
          recordPath: join(dir, HOST_STATE_FILE)
        })
        expect(delays).toEqual([100, 200, 50])
        expect(live.close).toHaveBeenCalledOnce()
        expect(existsSync(join(dir, HOST_STATE_FILE))).toBe(false)
      }
      expect(spawn).not.toHaveBeenCalled()
    }
  )

  it.skipIf(process.platform === 'win32').each([false, true])(
    'boots without reading an inaccessible archive (eligible host present: %s)',
    async (present) => {
      const state = present ? localGeneration() : undefined
      if (state) rmSync(join(dir, HOST_STATE_FILE))
      const hostDir = join(dir, 'session-host')
      const quarantine = join(hostDir, 'quarantine')
      mkdirSync(quarantine, { recursive: true })
      chmodSync(quarantine, 0)
      try {
        const result = await findOrStartHost({
          userDataDir: dir,
          spawn: () => new FakeChild(),
          connect: async () =>
            makeFakeClient({
              protocol: PROTOCOL_VERSION,
              hostPid: 73,
              startedAt: 200,
              folderId: recordFiles.hostFolderId(hostDir)
            })
        })
        expect(result.reused).toBe(present)
      } finally {
        chmodSync(quarantine, 0o700)
      }
    }
  )

  it('keeps damaged record bytes in place when the fresh-choice list cannot be written', async () => {
    const old = localGeneration()
    const path = join(dir, HOST_STATE_FILE)
    const folder = dirname(old.tokenFile)
    writeFileSync(path, '{')
    const write = vi.spyOn(recordFiles, 'publishDecision').mockImplementationOnce(() => {
      throw new Error('list busy')
    })
    const spawn = vi.fn(() => new FakeChild())
    try {
      await expect(findOrStartHost({ userDataDir: dir, recovery: 'quarantine', spawn })).rejects.toMatchObject({
        code: 'archive-unavailable',
        message: expect.stringContaining('list busy')
      })
      expect(write).toHaveBeenCalledWith(
        join(folder, 'set-aside.json'),
        expect.stringContaining(basename(old.tokenFile).slice(6)),
        undefined,
        expect.any(Function),
        expect.any(Function)
      )
      expect(readFileSync(path, 'utf8')).toBe('{')
      expect(existsSync(join(folder, 'quarantine'))).toBe(false)
      expect(existsSync(old.tokenFile)).toBe(true)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
  })

  it('preserves a damaged set-aside list and refuses before probing, moving or spawning', async () => {
    const old = localGeneration()
    const file = join(dirname(old.tokenFile), 'set-aside.json')
    writeFileSync(file, '["incomplete')
    const spawn = vi.fn(() => new FakeChild())
    const connect = vi.fn(async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 73, startedAt: 200 }))
    for (const recovery of [undefined, 'quarantine'] as const) {
      await expect(findOrStartHost({ userDataDir: dir, recovery, spawn, connect })).rejects.toMatchObject({
        code: 'archive-unavailable',
        canStartFresh: false,
        message: expect.stringMatching(/moving it aside discards every set-aside decision/i)
      })
    }
    const error = await findOrStartHost({ userDataDir: dir, spawn, connect }).catch((e: SessionHostRefusal) => e)
    expect(error).toMatchObject({ message: expect.stringContaining(file), recoveryTarget: undefined })
    expect(readFileSync(file, 'utf8')).toBe('["incomplete')
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(old)
    expect(readFileSync(old.tokenFile, 'utf8')).toBe('original')
    expect(connect).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('preserves a verified live host that outlasts the exit grace on a refusing endpoint', async () => {
    const state = localGeneration()
    let elapsed = 0
    const verify = vi.fn(async () => 'ours' as const)
    const pidAlive = vi.fn(() => true)
    const connect = vi.fn(async () => {
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })
    })
    const attempt = findOrStartHost({
      userDataDir: dir,
      connect,
      isPidAlive: pidAlive,
      inspectProcess: verify,
      now: () => elapsed,
      sleep: async (ms) => {
        expect(ms).toBeGreaterThan(0)
        expect(ms).toBeLessThanOrEqual(250)
        elapsed += ms
      }
    })
    await expect(attempt).rejects.toMatchObject({
      code: 'host-unreachable',
      pid: state.pid,
      recordPath: join(dir, HOST_STATE_FILE)
    })
    await expect(attempt).rejects.toThrow(/PID 32.*endpoint is unavailable/)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(pidAlive).toHaveBeenCalledWith(state.pid)
    expect(verify).toHaveBeenCalledWith(state)
    expect(elapsed).toBeGreaterThanOrEqual(1000)
    expect(elapsed).toBeLessThanOrEqual(3000)
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(state)
    expect(readFileSync(state.tokenFile, 'utf8')).toBe('original')
  })

  it('uses monotonic elapsed time for the exit grace despite a forward wall-clock step', async () => {
    localGeneration()
    const wall = Date.now.bind(Date)
    const start = performance.now()
    const jump = vi.spyOn(Date, 'now').mockImplementation(() => wall() + (performance.now() - start > 100 ? 30000 : 0))
    try {
      await expect(
        findOrStartHost({
          userDataDir: dir,
          isPidAlive: () => true,
          inspectProcess: async () => 'ours',
          connect: async () => {
            throw Object.assign(new Error('gone'), { code: 'ENOENT' })
          }
        })
      ).rejects.toThrow(/sessions are unreachable/i)
      expect(performance.now() - start).toBeGreaterThanOrEqual(1900)
    } finally {
      jump.mockRestore()
    }
  })

  it('replaces the generation when the verified PID is recycled during the exit grace', async () => {
    const state = localGeneration()
    let elapsed = 0
    const result = await findOrStartHost({
      userDataDir: dir,
      isPidAlive: () => true,
      inspectProcess: async () => (elapsed === 0 ? 'ours' : 'not-ours'),
      now: () => elapsed,
      sleep: async (ms) => {
        elapsed += ms
      },
      spawn: () => new FakeChild(),
      connect: async (socket) => {
        if (socket === state.socket) throw Object.assign(new Error('gone'), { code: 'ENOENT' })
        return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 43210, startedAt: elapsed })
      }
    })
    expect(result.reused).toBe(false)
    expect(readFileSync(retiredKey(state), 'utf8')).toBe('original')
  })

  it.each(['missing', 'transient read error'])(
    'retains a potentially live generation across a %s token',
    async (fault) => {
      const state = localGeneration()
      const read = recordFiles.readPrivateRecord
      const failure = vi.spyOn(recordFiles, 'readPrivateRecord').mockImplementation((path, ...args) => {
        if (path === state.tokenFile)
          throw Object.assign(new Error(fault), { code: fault === 'missing' ? 'ENOENT' : 'EACCES' })
        return read(path, ...args)
      })
      const spawn = vi.fn(() => {
        throw new Error('unexpected replacement')
      })
      try {
        await expect(
          findOrStartHost({
            userDataDir: dir,
            spawn,
            isPidAlive: () => true,
            inspectProcess: async () => 'unknown',
            reuseTimeoutMs: 0
          })
        ).rejects.toThrow(/preserved/)
        expect(spawn).not.toHaveBeenCalled()
        expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(state)
        expect(readFileSync(state.tokenFile, 'utf8')).toBe('original')
      } finally {
        failure.mockRestore()
      }
    }
  )

  it('starts fresh promptly with an absent endpoint, a missing token and a recycled PID', async () => {
    const state = localGeneration()
    rmSync(state.tokenFile)
    const elapsed = performance.now()
    const next = await findOrStartHost({
      userDataDir: dir,
      isPidAlive: () => true,
      inspectProcess: async () => 'not-ours',
      reuseTimeoutMs: 10,
      spawn: () => new FakeChild(),
      connect: async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 55, startedAt: 1000 })
    })
    expect(next.reused).toBe(false)
    expect(performance.now() - elapsed).toBeLessThan(1000)
  })

  it.skipIf(process.platform === 'win32')(
    'authenticates a whole record at its recorded socket through a directory alias',
    async () => {
      const state = localGeneration()
      const alias = join(dir, 'socket-directory')
      symlinkSync(dirname(state.socket), alias)
      state.socket = join(alias, basename(state.socket))
      writePrivateFile(join(dir, HOST_STATE_FILE), JSON.stringify(state))
      const connect = vi.fn(async () =>
        makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: state.pid, startedAt: state.startedAt })
      )
      const result = await findOrStartHost({ userDataDir: dir, connect, reuseTimeoutMs: 0 })
      expect(result.reused).toBe(true)
      expect(connect.mock.calls).toEqual([[state.socket, 'original', 1]])
    }
  )

  it.each(
    ['different generations', 'foreign endpoint id', 'aliased token'].flatMap((damage) =>
      (process.platform === 'win32' ? [false] : [false, true]).map((alternate) => ({ damage, alternate }))
    )
  )(
    'quarantines $damage and probes permitted endpoints (alternate temporary root: $alternate)',
    async ({ damage, alternate }) => {
      const dataDir = join(dir, 'long-' + 'a'.repeat(90))
      mkdirSync(dataDir)
      const root = alternate ? mkdtempSync('/tmp/mc-old-root-') : '/tmp'
      const reads = vi.spyOn(recordFiles, 'readPrivateRecord')
      try {
        if (process.platform !== 'win32') vi.stubEnv('TMPDIR', root)
        const state = localGeneration(dataDir)
        const alias = join(dir, 'alias')
        symlinkSync(join(dataDir, 'session-host'), alias, 'junction')
        const other = allocateHostSocketPath(dataDir, 'cafe00000000', process.platform)
        const record = { ...state }
        if (damage === 'different generations') record.socket = other
        if (damage === 'foreign endpoint id') record.socket = join(dir, 'wrong', basename(other))
        if (damage === 'aliased token') record.tokenFile = join(alias, basename(state.tokenFile))
        const path = join(dataDir, HOST_STATE_FILE)
        const raw = JSON.stringify(record, null, 1)
        writePrivateFile(path, raw)
        const spawn = vi.fn(() => new FakeChild())
        const connect = vi.fn<(socket: string) => Promise<LauncherClient>>().mockResolvedValue(
          makeFakeClient({
            protocol: PROTOCOL_VERSION,
            hostPid: 42,
            startedAt: 1,
            folderId: recordFiles.hostFolderId(dirname(state.tokenFile))
          })
        )
        const isPidAlive = vi.fn(() => false)
        const recovered = await findOrStartHost({ userDataDir: dataDir, spawn, connect, isPidAlive })
        expect(recovered.reused).toBe(true)
        const permitted = new Set([state.socket])
        if (alternate) permitted.add(join(root, `vc-sh-${process.getuid?.()}`, basename(state.socket)))
        expect(permitted.has(recovered.state.socket)).toBe(true)
        expect(spawn).not.toHaveBeenCalled()
        const dialed = new Set(connect.mock.calls.map(([socket]) => socket))
        expect(dialed).toEqual(permitted)
        if (record.socket !== state.socket) expect(dialed.has(record.socket)).toBe(false)
        if (record.tokenFile !== state.tokenFile)
          expect(reads.mock.calls.map(([path]) => path)).not.toContain(record.tokenFile)
        expect(isPidAlive).not.toHaveBeenCalled()
        const folder = join(dataDir, 'session-host', 'quarantine')
        expect(readFileSync(join(folder, readdirSync(folder)[0]), 'utf8')).toBe(raw)
        expect(readFileSync(state.tokenFile, 'utf8')).toBe('original')
      } finally {
        reads.mockRestore()
        vi.unstubAllEnvs()
        if (alternate) rmSync(root, { recursive: true })
      }
    }
  )

  it.each([true, false])(
    'probes the endpoint with a missing credential and dead recorded PID (listening: %s)',
    async (listening) => {
      const state = localGeneration()
      rmSync(state.tokenFile)
      const listener = createServer((peer) => {
        peer.on('error', () => peer.destroy())
        peer.end()
      })
      if (listening) {
        listener.listen(state.socket)
        await once(listener, 'listening')
      }
      // A probe closes on client connect. Windows can dispatch the server's connection callback later.
      const clients = channel('net.client.socket')
      const probes: { connected: boolean }[] = []
      function observeProbe(message: unknown): void {
        const { socket } = message as { socket: Socket }
        const probe = { connected: false }
        probes.push(probe)
        socket.once('connect', () => {
          probe.connected = true
        })
      }
      const spawn = vi.fn(() => new FakeChild())
      clients.subscribe(observeProbe)
      try {
        const attempt = findOrStartHost({
          userDataDir: dir,
          isPidAlive: () => false,
          reuseTimeoutMs: 0,
          spawn,
          connect: async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 42, startedAt: 1 })
        })
        if (listening) {
          await expect(attempt).rejects.toThrow(/preserved/i)
          expect(spawn).not.toHaveBeenCalled()
          expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(state)
        } else {
          expect((await attempt).reused).toBe(false)
          expect(spawn).toHaveBeenCalledOnce()
        }
        expect(probes).toHaveLength(2)
        // With no retry window the initial dial gets 1 ms. The final probe gets the full connect timeout.
        expect(probes[1].connected).toBe(listening)
      } finally {
        clients.unsubscribe(observeProbe)
        if (listener.listening) await new Promise<void>((done) => listener.close(() => done()))
      }
    }
  )

  it('retains the original token if an authenticated replacement fails to publish', async () => {
    const state = localGeneration()
    const statePath = join(dir, HOST_STATE_FILE)
    const write = recordFiles.writeHostState
    const blocked = vi.spyOn(recordFiles, 'writeHostState').mockImplementation((path, data) => {
      if (path === statePath) throw new Error('publication blocked')
      write(path, data)
    })
    try {
      await expect(
        findOrStartHost({
          userDataDir: dir,
          isPidAlive: () => false,
          spawn: () => new FakeChild(),
          connect: async (socket) => {
            if (socket === state.socket) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
            return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 88, startedAt: 200 })
          }
        })
      ).rejects.toThrow('publication blocked')
      expect(readFileSync(state.tokenFile, 'utf8')).toBe('original')
      expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual(state)
    } finally {
      blocked.mockRestore()
    }
  })

  it('retains the credential and repeats the durability barrier before acknowledging after a final flush error', async () => {
    const path = join(dir, HOST_STATE_FILE)
    const write = recordFiles.writeHostState
    const writes = vi.spyOn(recordFiles, 'writeHostState').mockImplementationOnce((...args) => {
      write(...args)
      throw new Error('late directory flush')
    })
    const held = vi
      .spyOn(recordFiles, 'flushPublishedFile')
      .mockRejectedValueOnce(new Error('final directory flush failed'))
    const client = {
      ...makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 88, startedAt: 200, publicationPending: true }),
      cancelPublication: vi.fn(async () => {})
    }
    const acknowledge = vi.spyOn(client, 'acknowledgePublication')
    const options = { userDataDir: dir, spawn: vi.fn(() => new FakeChild()), connect: async () => client }
    try {
      await expect(findOrStartHost(options)).rejects.toThrow('final directory flush failed')
      const state: HostState = JSON.parse(readFileSync(path, 'utf8'))
      const credential = readFileSync(state.tokenFile)
      expect(acknowledge).not.toHaveBeenCalled()
      expect(client.cancelPublication).not.toHaveBeenCalled()
      expect(held).toHaveBeenCalledOnce()
      const retry = await findOrStartHost(options)
      expect(retry.reused).toBe(true)
      expect(retry.state).toEqual(state)
      expect(readFileSync(state.tokenFile)).toEqual(credential)
      expect(writes).toHaveBeenCalledTimes(2)
      expect(acknowledge).toHaveBeenCalledOnce()
      expect(options.spawn).toHaveBeenCalledOnce()
    } finally {
      held.mockRestore()
      writes.mockRestore()
    }
  })

  it('retires the exact prior record and keeps its token when publishing a replacement', async () => {
    const deadState = localGeneration()
    const oldToken = deadState.tokenFile
    const raw = JSON.stringify(deadState, null, 3) + '\n'
    writePrivateFile(join(dir, HOST_STATE_FILE), raw)

    const freshClient = makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 2222, startedAt: 2000 })
    const fakeChild = new FakeChild()
    const connect = vi.fn(async (socket: string) => {
      if (socket === deadState.socket) throw Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' })
      // Old token must still exist until the new host is authenticated and published.
      expect(existsSync(oldToken)).toBe(true)
      return freshClient
    })

    const result = await findOrStartHost({
      userDataDir: dir,
      entryPath: '/app/out/main/sessionhost.js',
      isPidAlive: () => false,
      connect,
      sleep: async () => {},
      spawn: () => fakeChild
    })

    expect(result.reused).toBe(false)
    expect(result.state.pid).toBe(2222)
    expect(result.state.socket).not.toBe(deadState.socket)
    expect(existsSync(oldToken)).toBe(false)
    expect(readFileSync(retiredKey(deadState), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, 'session-host', 'retired', basename(oldToken).slice(6) + '.json'), 'utf8')).toBe(raw)
  })

  it('keeps the retired record and both credentials if the new acknowledgement reply is lost', async () => {
    const prior = localGeneration()
    const path = join(dir, HOST_STATE_FILE)
    const bytes = readFileSync(path)
    const replacement = makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 77, startedAt: 123 })
    replacement.acknowledgePublication = async () => {
      throw new Error('reply lost')
    }
    await expect(
      findOrStartHost({
        userDataDir: dir,
        spawn: () => new FakeChild(),
        isPidAlive: () => false,
        connect: async (socket) => {
          if (socket === prior.socket) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
          return replacement
        }
      })
    ).rejects.toMatchObject({
      code: 'host-unreachable',
      pid: undefined,
      message: expect.stringContaining('reply lost')
    })
    const current: HostState = JSON.parse(readFileSync(path, 'utf8'))
    expect(current.socket).not.toBe(prior.socket)
    expect(existsSync(current.tokenFile)).toBe(true)
    expect(readFileSync(retiredKey(prior), 'utf8')).toBe('original')
    expect(readFileSync(join(dir, 'session-host', 'retired', basename(prior.tokenFile).slice(6) + '.json'))).toEqual(
      bytes
    )
  })

  it('preserves a prior retirement archive and supports quarantine when its destination is occupied', async () => {
    const prior = localGeneration()
    const hostDir = dirname(prior.tokenFile)
    const path = join(dir, HOST_STATE_FILE)
    const raw = readFileSync(path)
    const id = basename(prior.tokenFile).slice(6)
    const retired = join(hostDir, 'retired', id + '.json')
    mkdirSync(dirname(retired))
    writeFileSync(retired, 'previous archive')
    const options = {
      userDataDir: dir,
      isPidAlive: () => false,
      spawn: () => new FakeChild(),
      connect: async (socket: string) => {
        if (socket === prior.socket) throw Object.assign(new Error('absent'), { code: 'ENOENT' })
        return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 55, startedAt: 1000 })
      }
    }
    const refusal = await findOrStartHost(options).catch((e: SessionHostRefusal) => e)
    if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected a retirement refusal')
    expect(refusal).toMatchObject({ code: 'archive-unavailable', recordPath: path, canStartFresh: true })
    expect(readFileSync(path)).toEqual(raw)
    const result = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: refusal.recoveryTarget
    })
    expect(result.reused).toBe(false)
    const folder = join(hostDir, 'quarantine')
    expect(readFileSync(join(folder, readdirSync(folder)[0]))).toEqual(raw)
    expect(readFileSync(retired, 'utf8')).toBe('previous archive')
    expect(readFileSync(join(folder, readdirSync(folder).find((file) => file.endsWith('.key'))!), 'utf8')).toBe(
      'original'
    )
  })

  it('names the obstructing archive entry and boots after it is moved aside', async () => {
    const hostDir = join(dir, 'session-host')
    mkdirSync(hostDir)
    const obstruction = join(hostDir, 'quarantine')
    writeFileSync(obstruction, 'keep the obstruction')
    const path = join(dir, HOST_STATE_FILE)
    writeFileSync(path, 'truncated')
    const options = {
      userDataDir: dir,
      spawn: vi.fn(() => new FakeChild()),
      connect: async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 42, startedAt: 200 })
    }
    const refusal = await findOrStartHost(options).catch((error: SessionHostRefusal) => error)
    if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected archive refusal')
    expect(refusal.code).toBe('archive-unavailable')
    expect(refusal.message).toContain(`Move the entry at ${obstruction} aside and retry`)
    expect(readFileSync(path, 'utf8')).toBe('truncated')
    expect(options.spawn).not.toHaveBeenCalled()
    renameSync(obstruction, join(dir, 'obstruction.saved'))
    expect((await findOrStartHost(options)).reused).toBe(false)
    expect(readFileSync(join(obstruction, readdirSync(obstruction)[0]), 'utf8')).toBe('truncated')
    expect(readFileSync(join(dir, 'obstruction.saved'), 'utf8')).toBe('keep the obstruction')
  })

  it('quarantines foreign state and preserves local records with unsafe credentials', async () => {
    const otherDir = mkdtempSync(join(tmpdir(), 'mc-launcher-other-'))
    try {
      const foreignToken = join(otherDir, 'token-000000000ccc')
      writePrivateFile(foreignToken, 'foreign-secret')
      const copiedState: HostState = {
        socket: '\\\\.\\pipe\\vc-host-000000000ccc',
        tokenFile: foreignToken,
        pid: process.pid,
        startedAt: 1000
      }
      writePrivateFile(join(dir, HOST_STATE_FILE), JSON.stringify(copiedState))

      const freshClient = makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 5555, startedAt: 5000 })
      const connect = vi.fn(async (socket: string) => {
        expect(socket).not.toBe(copiedState.socket)
        return freshClient
      })

      const result = await findOrStartHost({
        userDataDir: dir,
        entryPath: '/app/out/main/sessionhost.js',
        platform: 'win32',
        isPidAlive: () => true,
        connect,
        sleep: async () => {},
        spawn: () => new FakeChild()
      })
      expect(result.reused).toBe(false)
      expect(connect).toHaveBeenCalledOnce()
      expect(existsSync(foreignToken)).toBe(true)

      // Oversized token file inside session-host/ must never be used or replaced while its recorded PID lives.
      const bigToken = join(dir, 'session-host', 'token-000000000ddd')
      writeFileSync(bigToken, 'x'.repeat(20_000))
      writePrivateFile(
        join(dir, HOST_STATE_FILE),
        JSON.stringify({
          socket: '\\\\.\\pipe\\vc-host-000000000ddd',
          tokenFile: bigToken,
          pid: process.pid,
          startedAt: 1000
        })
      )
      await expect(
        findOrStartHost({
          userDataDir: dir,
          entryPath: '/app/out/main/sessionhost.js',
          platform: 'win32',
          isPidAlive: () => true,
          connect: async (socket: string) => {
            expect(socket).not.toBe('\\\\.\\pipe\\vc-host-000000000ddd')
            return freshClient
          },
          sleep: async () => {},
          spawn: () => {
            throw new Error('replaced local generation')
          },
          inspectProcess: async () => 'unknown',
          reuseTimeoutMs: 0
        })
      ).rejects.toThrow(/preserved/i)

      // Symlink token file inside session-host/ must never be followed (POSIX).
      if (process.platform !== 'win32') {
        const symToken = join(dir, 'session-host', 'token-000000000eee')
        symlinkSync(foreignToken, symToken)
        writePrivateFile(
          join(dir, HOST_STATE_FILE),
          JSON.stringify({
            socket: '\\\\.\\pipe\\vc-host-000000000eee',
            tokenFile: symToken,
            pid: process.pid,
            startedAt: 1000
          })
        )
        await expect(
          findOrStartHost({
            userDataDir: dir,
            entryPath: '/app/out/main/sessionhost.js',
            platform: 'win32',
            isPidAlive: () => true,
            connect: async (socket: string) => {
              expect(socket).not.toBe('\\\\.\\pipe\\vc-host-000000000eee')
              return freshClient
            },
            sleep: async () => {},
            spawn: () => {
              throw new Error('replaced local generation')
            },
            inspectProcess: async () => 'unknown',
            reuseTimeoutMs: 0
          })
        ).rejects.toThrow(/preserved/i)
      }
    } finally {
      rmSync(otherDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    }
  })

  it('removes the newly created token on early child exit and closes the client if publishing state fails', async () => {
    const exitingChild = new FakeChild()
    await expect(
      findOrStartHost({
        userDataDir: dir,
        entryPath: '/app/out/main/sessionhost.js',
        platform: 'win32',
        sleep: async () => {},
        connect: async () => {
          exitingChild.emit('exit', 1, null)
          throw new Error('ECONNREFUSED')
        },
        spawn: () => exitingChild
      })
    ).rejects.toThrow(/exited before completing handshake.*code=1/)

    // Token created for the failed child must be cleaned up.
    const remainingTokens = readdirSync(join(dir, 'session-host')).filter((f) => f.startsWith('token-'))
    expect(remainingTokens).toEqual([])

    const hungChild = new FakeChild()
    let clock = 0
    await expect(
      findOrStartHost({
        userDataDir: dir,
        entryPath: '/app/out/main/sessionhost.js',
        platform: 'win32',
        startupTimeoutMs: 10_000,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        connect: async () => {
          throw new Error('still booting')
        },
        spawn: () => hungChild
      })
    ).rejects.toThrow(/failed to start within 10000 ms.*still booting/)
    expect(hungChild.kill).not.toHaveBeenCalled()

    // If publishing state fails after handshake, close the authenticated client.
    const unpublishedChild = new FakeChild()
    const authedClient = makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 9999, startedAt: 4444 })
    await expect(
      findOrStartHost({
        userDataDir: dir,
        entryPath: '/app/out/main/sessionhost.js',
        platform: 'win32',
        sleep: async () => {},
        connect: async () => {
          // Make session-host.json a directory so atomic rename publish fails.
          mkdirSync(join(dir, HOST_STATE_FILE))
          return authedClient
        },
        spawn: () => unpublishedChild
      })
    ).rejects.toThrow()
    expect(unpublishedChild.kill).not.toHaveBeenCalled()
    expect(authedClient.close).toHaveBeenCalledOnce()
  })

  it.each(['', 'broker stderr detail'])(
    'maps Windows broker failure to a typed startup refusal (%s)',
    async (detail) => {
      const broker = vi
        .spyOn(windowsHost, 'startWindowsHost')
        .mockImplementation(async (_cmd, _args, _cwd, _env, stderr) => {
          if (detail) writeFileSync(stderr, detail)
          throw Object.assign(new Error('ticket reply held'), { code: 'EBUSY' })
        })
      try {
        const err = await findOrStartHost({
          userDataDir: dir,
          platform: 'win32',
          entryPath: fileURLToPath(import.meta.url)
        }).catch((e: unknown) => e)
        expect(err).toBeInstanceOf(SessionHostRefusal)
        expect(err).toMatchObject({
          code: 'host-unreachable',
          recordPath: join(dir, HOST_STATE_FILE),
          canStartFresh: false
        })
        expect((err as Error).message).toContain('ticket reply held')
        if (detail) expect((err as Error).message).toContain(detail)
        expect(readdirSync(join(dir, 'session-host')).filter((f) => /^(startup-|token-)/.test(f))).toEqual([])
      } finally {
        broker.mockRestore()
      }
    }
  )

  it('gives the host a full handshake budget after a slow Windows broker returns', async () => {
    let clock = 0
    const child = new FakeChild()
    const broker = vi.spyOn(windowsHost, 'startWindowsHost').mockImplementation(async () => {
      clock += 9500
      return child
    })
    const budgets: number[] = []
    try {
      const result = await findOrStartHost({
        userDataDir: dir,
        entryPath: fileURLToPath(import.meta.url),
        platform: 'win32',
        now: () => clock,
        startupTimeoutMs: 10000,
        sleep: async (ms) => {
          clock += ms
        },
        connect: async (_socket, _token, ms) => {
          budgets.push(ms!)
          if (budgets.length === 1) {
            clock += 1000
            throw new Error('still starting')
          }
          return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: child.pid, startedAt: 1 })
        }
      })
      expect(result.state.pid).toBe(child.pid)
      expect(broker.mock.calls[0][2]).toBe(homedir())
      expect(budgets).toEqual([2000, 2000])
      expect(child.kill).not.toHaveBeenCalled()
    } finally {
      broker.mockRestore()
    }
  })

  it('keeps a live launcher lock across a clock jump', async () => {
    let release!: () => void
    let entered!: () => void
    const hold = new Promise<void>((r) => {
      release = r
    })
    const inside = new Promise<void>((r) => {
      entered = r
    })
    const spawn = vi.fn(() => new FakeChild())
    const options = {
      userDataDir: dir,
      spawn,
      connect: async () => {
        entered()
        await hold
        return makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 42, startedAt: 1 })
      }
    }
    const first = findOrStartHost(options)
    await inside
    const second = findOrStartHost({ ...options, now: () => Date.now() + 120000 })
    try {
      await new Promise((r) => setTimeout(r, 100))
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await Promise.all([first, second])
    }
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a linked private host directory before accessing its files',
    async () => {
      const other = join(dir, 'elsewhere')
      mkdirSync(other)
      symlinkSync(other, join(dir, 'session-host'))
      const spawn = vi.fn(() => new FakeChild())
      await expect(
        findOrStartHost({
          userDataDir: dir,
          spawn,
          connect: async () => makeFakeClient({ protocol: PROTOCOL_VERSION, hostPid: 42, startedAt: 1 })
        })
      ).rejects.toThrow(/directory/i)
      expect(readdirSync(other)).toEqual([])
    }
  )

  it('resolves sessionhost.js directly or from a chunks subdirectory and allocates bounded POSIX sockets', () => {
    const outMain = join(dir, 'out', 'main')
    const chunksDir = join(outMain, 'chunks')
    mkdirSync(chunksDir, { recursive: true })
    const built = join(outMain, 'sessionhost.js')
    writeFileSync(built, '// entry\n')

    expect(resolveHostEntryPath(outMain)).toBe(built)
    expect(resolveHostEntryPath(chunksDir)).toBe(built)

    const winPipe = allocateHostSocketPath(dir, 'abc123', 'win32')
    expect(winPipe).toBe('\\\\.\\pipe\\vc-host-abc123')

    if (process.platform !== 'win32') {
      const deepUserData = join(dir, 'a'.repeat(95))
      const unixPath = allocateHostSocketPath(deepUserData, 'abc123def456', 'darwin')
      expect(Buffer.byteLength(unixPath)).toBeLessThanOrEqual(103)
      expect(unixPath).toContain('abc123def456.s')
    }
  })
})

describe('session host launcher (real host process)', { timeout: 30000 }, () => {
  let dir: string
  let entry: string
  const activeClients: SessionClient[] = []
  const hostPids = new Set<number>()
  const panePids = new Set<number>()
  const serversToClose: Server[] = []

  function trackHost(client: SessionClient, pid: number): void {
    activeClients.push(client)
    hostPids.add(pid)
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mc-launcher-real-'))
    entry = await buildTestHost(join(dir, 'sessionhost.cjs'))
  })

  afterEach(async () => {
    try {
      for (const srv of serversToClose.splice(0)) {
        await new Promise<void>((resolveClose) => srv.close(() => resolveClose()))
      }
      for (const c of activeClients.splice(0)) {
        await c.request({ op: 'shutdown' }).catch(() => {})
        c.close()
        await c.closed
      }
    } finally {
      const pids = [...hostPids]
      hostPids.clear()
      for (const pid of pids) killTestHost(pid)
      const allPids = [...pids, ...panePids]
      panePids.clear()
      await removeHostTestDirectory(dir, allPids)
    }
  })

  it('creates its first pane after the host data folder was removed and recreated', async () => {
    const data = join(dir, process.platform === 'win32' ? 'data' : 'data'.repeat(30))
    const saved = join(dir, 'backup')
    const options = {
      userDataDir: data,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(options)
    trackHost(first.client, first.state.pid)
    cpSync(data, saved, { recursive: true })
    rmSync(data, { recursive: true })
    cpSync(saved, data, { recursive: true })
    const again = await findOrStartHost(options)
    trackHost(again.client, again.state.pid)
    expect(again.state.pid).toBe(first.state.pid)
    for (const [name, cwd, wanted] of [
      ['requested', dir, dir],
      ['default_home', '', homedir()]
    ]) {
      const file = join(dir, name + '.txt')
      const worker = await again.client.request({
        op: 'create',
        name,
        rows: 6,
        cols: 40,
        launch: {
          file: process.execPath,
          args: [
            '-e',
            "require('node:fs').writeFileSync(process.argv[1], process.cwd()); setInterval(()=>{},60000)",
            file
          ],
          cwd,
          env: {},
          unsetEnv: []
        }
      })
      if (worker.pid) panePids.add(worker.pid)
      await expect.poll(() => existsSync(file) && realpathSync(readFileSync(file, 'utf8'))).toBe(realpathSync(wanted))
    }
  })

  it('cancels only its pending host when a different record appears before publication', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const live = await findOrStartHost(options)
    trackHost(live.client, live.state.pid)
    const record = join(dir, HOST_STATE_FILE)
    const bytes = readFileSync(record)
    rmSync(record)
    renameSync(live.state.tokenFile, join(dir, 'saved-key'))
    let abandoned = 0
    const found = await findOrStartHost({
      ...options,
      connect: async (socket, token, ms) => {
        const client = await SessionClient.connect(socket, token, undefined, ms)
        if (!abandoned) {
          abandoned = client.hostInfo.hostPid
          hostPids.add(abandoned)
          renameSync(join(dir, 'saved-key'), live.state.tokenFile)
          writeFileSync(record, bytes)
        }
        return client
      }
    })
    trackHost(found.client, found.state.pid)
    expect(found.state).toEqual(live.state)
    expect(found.reused).toBe(true)
    expect(readFileSync(record)).toEqual(bytes)
    await waitForTestProcessExit(abandoned)
    await expect(found.client.request({ op: 'cancelPublication' })).rejects.toThrow(/already published/i)
    expect(await live.client.request({ op: 'census' })).toEqual([])
  })

  it('starts a real host, reuses it, replaces it after kill, and refuses a foreign listener when old pid is dead', async () => {
    const userDataDir = join(dir, 'userData')
    const nodeEnv = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }

    // 1. Start fresh host.
    const first = await findOrStartHost({
      userDataDir,
      entryPath: entry,
      scrollback: DEFAULT_SCROLLBACK,
      env: nodeEnv
    })
    trackHost(first.client, first.state.pid)
    expect(first.reused).toBe(false)
    expect(first.state.pid).toBeGreaterThan(0)
    expect(await first.client.request({ op: 'census' })).toEqual([])

    // Create a durable session to prove reuse hits the exact same host.
    const worker = await first.client.request({
      op: 'create',
      name: 'launcher_probe',
      cols: 40,
      rows: 10,
      launch: {
        file: process.execPath,
        args: ['-e', 'setInterval(() => {}, 1 << 30)'],
        cwd: dir,
        env: {},
        unsetEnv: []
      }
    })

    if (worker.pid) panePids.add(worker.pid)

    // The first connection fails transiently. Retry and recover the same pane.
    let attempts = 0
    const second = await findOrStartHost({
      userDataDir,
      entryPath: entry,
      connect: (path, token, ms) => {
        if (++attempts === 1) throw new Error('temporary handshake failure')
        return SessionClient.connect(path, token, ms)
      },
      env: nodeEnv
    })
    trackHost(second.client, second.state.pid)
    expect(second.reused).toBe(true)
    expect(second.state).toEqual(first.state)
    expect((await second.client.request({ op: 'census' })).map((s) => s.name)).toEqual(['launcher_probe'])

    // 3. Kill the host process directly; next call starts a replacement and updates state.
    process.kill(first.state.pid)
    await Promise.all([first.client.closed, second.client.closed])
    first.client.close()
    second.client.close()

    const third = await findOrStartHost({
      userDataDir,
      entryPath: entry,
      env: nodeEnv
    })
    trackHost(third.client, third.state.pid)
    expect(third.reused).toBe(false)
    expect(third.state.socket).not.toBe(first.state.socket)
    expect(third.state.pid).not.toBe(first.state.pid)
    expect(await third.client.request({ op: 'census' })).toEqual([])
    expect(JSON.parse(readFileSync(join(userDataDir, HOST_STATE_FILE), 'utf8'))).toEqual(third.state)

    // Shut down third host before foreign-listener test so its PID is confirmed dead.
    const deadPid = third.state.pid
    await third.client.request({ op: 'shutdown' })
    await third.client.closed
    third.client.close()
    await waitForTestProcessExit(deadPid)

    // A listener answered. A dead recorded PID alone cannot prove the endpoint is abandoned.
    const otherId = randomUUID().replaceAll('-', '').slice(0, 12)
    const foreignSocket = allocateHostSocketPath(realpathSync(userDataDir), otherId, process.platform)
    const foreignConns = new Set<Socket>()
    const foreignServer = createServer((conn) => {
      foreignConns.add(conn)
      conn.once('close', () => foreignConns.delete(conn))
      conn.end('not-our-session-host\n', () => conn.destroy())
    })
    serversToClose.push({
      close: (cb?: () => void) => {
        for (const conn of foreignConns) conn.destroy()
        return foreignServer.close(cb)
      }
    } as Server)
    await new Promise<void>((resolveListen, rejectListen) => {
      foreignServer.once('error', rejectListen)
      foreignServer.listen(foreignSocket, () => resolveListen())
    })
    const fakeTokenFile = join(realpathSync(userDataDir), 'session-host', `token-${otherId}`)
    writePrivateFile(fakeTokenFile, 'deadbeef'.repeat(8))
    const foreignState: HostState = {
      socket: foreignSocket,
      tokenFile: fakeTokenFile,
      pid: deadPid,
      startedAt: Date.now()
    }
    writePrivateFile(join(userDataDir, HOST_STATE_FILE), JSON.stringify(foreignState))

    await expect(
      findOrStartHost({
        userDataDir,
        entryPath: entry,
        env: nodeEnv,
        reuseTimeoutMs: 200,
        spawn: () => {
          throw new Error('unexpected replacement')
        }
      })
    ).rejects.toThrow(/preserv/i)
    expect(JSON.parse(readFileSync(join(userDataDir, HOST_STATE_FILE), 'utf8'))).toEqual(foreignState)
    expect(existsSync(fakeTokenFile)).toBe(true)
  })

  it.skipIf(process.platform === 'win32').each(['whole', 'missing'])(
    'preserves a paused live host with a %s record and reuses its worker after SIGCONT',
    async (record) => {
      const userDataDir = join(dir, 'durability')
      const nodeEnv = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }

      const first = await findOrStartHost({ userDataDir, entryPath: entry, env: nodeEnv })
      trackHost(first.client, first.state.pid)
      const worker = await first.client.request({
        op: 'create',
        name: 'keep_alive_pane',
        cols: 40,
        rows: 10,
        launch: {
          file: process.execPath,
          args: ['-e', 'setInterval(() => {}, 1 << 30)'],
          cwd: dir,
          env: {},
          unsetEnv: []
        }
      })

      if (worker.pid) panePids.add(worker.pid)
      if (record === 'missing') rmSync(join(userDataDir, HOST_STATE_FILE))
      process.kill(first.state.pid, 'SIGSTOP')
      try {
        await expect(
          findOrStartHost({
            userDataDir,
            entryPath: entry,
            env: nodeEnv,
            reuseTimeoutMs: 600,
            reuseConnectTimeoutMs: 150
          }).then((r) => {
            trackHost(r.client, r.state.pid)
            return r
          })
        ).rejects.toThrow(/could not verify.*preserved/is)

        expect(existsSync(first.state.tokenFile)).toBe(true)
        if (record === 'whole')
          expect(JSON.parse(readFileSync(join(userDataDir, HOST_STATE_FILE), 'utf8'))).toEqual(first.state)
        else expect(existsSync(join(userDataDir, HOST_STATE_FILE))).toBe(false)
      } finally {
        process.kill(first.state.pid, 'SIGCONT')
      }

      const resumed = await findOrStartHost({ userDataDir, entryPath: entry, env: nodeEnv })
      trackHost(resumed.client, resumed.state.pid)
      expect(resumed.reused).toBe(true)
      expect(resumed.state).toEqual(first.state)
      expect((await resumed.client.request({ op: 'census' })).map((s) => s.name)).toEqual(['keep_alive_pane'])
    }
  )

  it.skipIf(process.platform === 'win32')(
    're-adopts the recorded host across two launcher processes with different temporary roots',
    async () => {
      const data = join(dir, 'long-data-' + 'a'.repeat(90))
      const env = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      const first = await findOrStartHost({ userDataDir: data, entryPath: entry, env })
      trackHost(first.client, first.state.pid)
      const worker = await first.client.request({
        op: 'create',
        name: 'prior_build',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const priorRoot = mkdtempSync('/tmp/mc-prev-')
      try {
        // Recreate the old allocator's spelling while keeping the actual listening socket and worker.
        const folder = join(priorRoot, `vc-sh-${process.getuid?.()}`)
        mkdirSync(folder, { mode: 0o700 })
        const socket = join(folder, basename(first.state.socket))
        renameSync(first.state.socket, socket)
        const record = join(data, HOST_STATE_FILE)
        const raw = JSON.stringify({ ...first.state, socket })
        writePrivateFile(record, raw)
        const driver = await buildLauncherDriver()
        for (const root of [priorRoot, dir]) {
          const result = await promisify(execFile)(process.execPath, [driver, data, entry, join(dir, 'seen'), '0'], {
            env: { ...env, TMPDIR: root }
          })
          const { pid, reused } = JSON.parse(result.stdout)
          hostPids.add(pid)
          expect({ pid, reused }).toEqual({ pid: first.state.pid, reused: true })
          expect(readFileSync(record, 'utf8')).toBe(raw)
        }
        expect(await first.client.request({ op: 'census' })).toMatchObject([{ name: 'prior_build', pid: worker.pid }])
      } finally {
        rmSync(priorRoot, { recursive: true, force: true })
      }
    }
  )

  it.each(['whole', 'missing'])(
    'adopts through a symlinked parent and preserves an empty credential with a %s record',
    async (record) => {
      const real = join(dir, 'real')
      const alias = join(dir, 'alias')
      mkdirSync(real)
      symlinkSync(real, alias, 'junction')
      const userDataDir = join(real, 'data')
      const options = { entryPath: entry, env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') } }
      const first = await findOrStartHost({ ...options, userDataDir })
      trackHost(first.client, first.state.pid)
      const pane = await first.client.request({
        op: 'create',
        name: 'record_restore',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (pane.pid) panePids.add(pane.pid)
      const viaAlias = await findOrStartHost({ ...options, userDataDir: join(alias, 'data') })
      trackHost(viaAlias.client, viaAlias.state.pid)
      expect(viaAlias.state).toEqual(first.state)
      const stateFile = join(userDataDir, HOST_STATE_FILE)
      const original = readFileSync(stateFile, 'utf8')
      const secret = readFileSync(first.state.tokenFile)
      if (record === 'missing') rmSync(stateFile)
      writeFileSync(first.state.tokenFile, '')
      try {
        await expect(
          findOrStartHost({ ...options, userDataDir, reuseTimeoutMs: 5 }).then((result) => {
            trackHost(result.client, result.state.pid)
            return result
          })
        ).rejects.toThrow(/preserved/i)
        if (record === 'missing') expect(existsSync(stateFile)).toBe(false)
        else expect(readFileSync(stateFile, 'utf8')).toBe(original)
      } finally {
        writeFileSync(first.state.tokenFile, secret)
      }
      const restored = await findOrStartHost({ ...options, userDataDir })
      trackHost(restored.client, restored.state.pid)
      expect(await restored.client.request({ op: 'census' })).toMatchObject([{ name: 'record_restore', pid: pane.pid }])
    }
  )

  it('starts a fresh host when a verified host exits during the grace after closing its endpoint', async () => {
    const entryPath = join(dir, 'draining.cjs')
    const draining = join(dir, 'endpoint-closed')
    const release = join(dir, 'may-exit')
    writeFileSync(
      entryPath,
      `
      const fs = require('node:fs')
      process.once('beforeExit', () => {
        fs.writeFileSync(${JSON.stringify(draining)}, '')
        const timer = setInterval(() => {
          if (fs.existsSync(${JSON.stringify(release)})) clearInterval(timer)
        }, 25)
        setTimeout(() => clearInterval(timer), 10000).unref()
      })
      require('./sessionhost.cjs')
    `
    )
    const opts = {
      userDataDir: dir,
      entryPath,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(opts)
    trackHost(first.client, first.state.pid)
    try {
      await first.client.request({ op: 'shutdown' })
      await expect.poll(() => existsSync(draining), { timeout: 5000 }).toBe(true)
      const verify = vi.fn(async (state: HostState) => {
        const matches = await inspectRecordedHost(state.pid, state.socket)
        writeFileSync(release, '')
        return matches
      })
      const next = await findOrStartHost({ ...opts, inspectProcess: verify })
      trackHost(next.client, next.state.pid)
      expect(verify).toHaveBeenCalledWith(first.state)
      expect(verify).toHaveResolvedWith('ours')
      expect(next.reused).toBe(false)
      expect(next.state.pid).not.toBe(first.state.pid)
      expect(existsSync(retiredKey(first.state))).toBe(true)
      expect(await next.client.request({ op: 'census' })).toEqual([])
    } finally {
      writeFileSync(release, '')
    }
  })

  it.each(['alternate entry', 'timed-out inspection', 'endpoint restored'])(
    'protects a live worker through an endpoint outage and %s',
    async (fault) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const first = await findOrStartHost(options)
      trackHost(first.client, first.state.pid)
      const worker = await first.client.request({
        op: 'create',
        name: 'still_running',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const alias = join(dir, 'other-entry.cjs')
      linkSync(entry, alias)
      let pipeUnavailable = process.platform === 'win32'
      const hidden = first.state.socket + '.off'
      const restore = (): void => {
        pipeUnavailable = false
        if (process.platform !== 'win32' && existsSync(hidden)) renameSync(hidden, first.state.socket)
      }
      if (process.platform !== 'win32') renameSync(first.state.socket, hidden)
      const timer = fault === 'endpoint restored' ? setTimeout(restore, 200) : undefined
      const start = performance.now()
      try {
        const attempt = findOrStartHost({
          ...options,
          entryPath: fault === 'alternate entry' ? alias : entry,
          connect: async (socket, token, budget) => {
            // A Windows named pipe cannot be renamed. Inject only its temporary absence.
            if (pipeUnavailable && socket === first.state.socket)
              throw Object.assign(new Error('pipe unavailable'), { code: 'ENOENT' })
            return SessionClient.connect(socket, token, undefined, budget)
          },
          ...(fault === 'timed-out inspection'
            ? {
                inspectProcess: (state: HostState) =>
                  inspectRecordedHost(
                    state.pid,
                    state.socket,
                    process.platform,
                    async (_pid, _platform, timeout) =>
                      (await promisify(execFile)(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { timeout }))
                        .stdout
                  )
              }
            : {})
        }).then((result) => {
          trackHost(result.client, result.state.pid)
          return result
        })
        if (fault === 'endpoint restored') {
          const result = await attempt
          expect(result.reused).toBe(true)
          expect(result.state).toEqual(first.state)
        } else {
          await expect(attempt).rejects.toThrow(
            fault === 'alternate entry' ? /sessions are unreachable/i : /could not verify/i
          )
          if (fault === 'timed-out inspection')
            expect(performance.now() - start).toBeGreaterThanOrEqual(process.platform === 'win32' ? 29900 : 2400)
        }
        expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(first.state)
        expect(existsSync(first.state.tokenFile)).toBe(true)
        expect(await first.client.request({ op: 'census' })).toMatchObject([{ name: 'still_running', pid: worker.pid }])
      } finally {
        clearTimeout(timer)
        restore()
      }
    },
    90000
  )

  it('replaces an absent endpoint promptly when a live unrelated process occupies the recorded PID', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(options)
    trackHost(first.client, first.state.pid)
    expect(await inspectRecordedHost(first.state.pid, first.state.socket)).toBe('ours')
    expect(await inspectRecordedHost(process.pid, first.state.socket)).toBe('not-ours')
    await first.client.request({ op: 'shutdown' })
    await waitForTestProcessExit(first.state.pid)
    writePrivateFile(join(dir, HOST_STATE_FILE), JSON.stringify({ ...first.state, pid: process.pid }))
    let attempts = 0
    const replacement = await findOrStartHost({
      ...options,
      reuseTimeoutMs: 250,
      connect: (socket, token, ms) => {
        if (socket === first.state.socket) attempts++
        return SessionClient.connect(socket, token, undefined, ms)
      }
    })
    trackHost(replacement.client, replacement.state.pid)
    expect(attempts).toBe(2)
    expect(replacement.reused).toBe(false)
    expect(replacement.state.pid).not.toBe(process.pid)
    expect(existsSync(retiredKey(first.state))).toBe(true)
  })

  it.each(['missing record', 'mixed record'])(
    'rediscovers the live worker by mutual proof with a %s',
    async (condition) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const first = await findOrStartHost(options)
      trackHost(first.client, first.state.pid)
      await first.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(first.state.pid)
      const live = await findOrStartHost(options)
      trackHost(live.client, live.state.pid)
      const worker = await live.client.request({
        op: 'create',
        name: 'discovery_worker',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const path = join(dir, HOST_STATE_FILE)
      const mixed = JSON.stringify({ ...live.state, socket: first.state.socket })
      if (condition === 'missing record') rmSync(path)
      else writePrivateFile(path, mixed)
      const savedToken = readFileSync(live.state.tokenFile)
      const found = await findOrStartHost(options)
      trackHost(found.client, found.state.pid)
      expect(found.reused).toBe(true)
      expect(found.state).toEqual(live.state)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(live.state)
      expect(readFileSync(live.state.tokenFile)).toEqual(savedToken)
      expect(await found.client.request({ op: 'census' })).toMatchObject([
        { name: 'discovery_worker', pid: worker.pid }
      ])
      const quarantine = join(dir, 'session-host', 'quarantine')
      if (condition === 'missing record') expect(existsSync(quarantine)).toBe(false)
      else expect(readFileSync(join(quarantine, readdirSync(quarantine)[0]), 'utf8')).toBe(mixed)
    }
  )

  it.each(['current', 'missing', 'older'])(
    'recovers the live worker beside a dead whole record with a %s list',
    async (listMode) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const predecessor = await findOrStartHost(options)
      trackHost(predecessor.client, predecessor.state.pid)
      const path = join(dir, HOST_STATE_FILE)
      const bytes = readFileSync(path)
      const key = readFileSync(predecessor.state.tokenFile)
      const list = join(dirname(predecessor.state.tokenFile), 'set-aside.json')
      await predecessor.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(predecessor.state.pid)
      const live = await findOrStartHost(options)
      trackHost(live.client, live.state.pid)
      const worker = await live.client.request({
        op: 'create',
        name: 'bravo',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      // Model a backed-up predecessor when the retirement destination does not exist yet.
      renameSync(dirname(retiredKey(predecessor.state)), join(dir, 'saved-retirement'))
      writeFileSync(path, bytes)
      writeFileSync(predecessor.state.tokenFile, key)
      if (listMode === 'missing') rmSync(list)
      if (listMode === 'older') writeFileSync(list, '[]')
      const result = await findOrStartHost(options)
      trackHost(result.client, result.state.pid)
      expect(result.reused).toBe(true)
      expect(result.state).toEqual(live.state)
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(live.state)
      expect(await result.client.request({ op: 'census' })).toMatchObject([{ name: 'bravo', pid: worker.pid }])
      const archived = listMode === 'current' ? 'quarantine' : 'retired'
      const area = join(dirname(list), archived)
      expect(readdirSync(area).some((f) => f.endsWith('.json') && readFileSync(join(area, f)).equals(bytes))).toBe(true)
      expect(JSON.parse(readFileSync(list, 'utf8'))).toContain(basename(predecessor.state.tokenFile).slice(6))
    }
  )

  it.each(['quarantine', 'retired'])(
    'never rediscovers a live host set aside in %s after losing the replacement record',
    async (area) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const old = await findOrStartHost(options)
      trackHost(old.client, old.state.pid)
      const worker = await old.client.request({
        op: 'create',
        name: 'archived_worker',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const replacement = await findOrStartHost(
        area === 'quarantine'
          ? { ...options, recovery: 'quarantine', expectedRecovery: await refusedRecordTarget(dir) }
          : {
              ...options,
              isPidAlive: (pid) => {
                // Simulate only the predecessor's disappearance. Windows also checks the broker and new host here.
                if (pid === old.state.pid) return false
                try {
                  return process.kill(pid, 0)
                } catch (error) {
                  return (error as NodeJS.ErrnoException).code !== 'ESRCH'
                }
              },
              connect: async (socket, token, budget) => {
                if (socket === old.state.socket) throw Object.assign(new Error('endpoint down'), { code: 'ENOENT' })
                return SessionClient.connect(socket, token, undefined, budget)
              }
            }
      )
      trackHost(replacement.client, replacement.state.pid)
      await replacement.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(replacement.state.pid)
      rmSync(join(dir, HOST_STATE_FILE))
      const next = await findOrStartHost(options)
      trackHost(next.client, next.state.pid)
      expect(next.reused).toBe(false)
      expect(await next.client.request({ op: 'census' })).toEqual([])
      expect(await old.client.request({ op: 'census' })).toMatchObject([{ name: 'archived_worker', pid: worker.pid }])
      const restored = await findOrStartHost({
        ...options,
        recovery: { restore: basename(old.state.tokenFile).slice(6) }
      })
      trackHost(restored.client, restored.state.pid)
      expect(await restored.client.request({ op: 'census' })).toMatchObject([
        { name: 'archived_worker', pid: worker.pid }
      ])
      expect(await next.client.request({ op: 'census' })).toEqual([])
    }
  )

  it.each(['hard link', 'directory'])(
    'probes a recordless generation with a %s in place of its key before starting fresh',
    async (kind) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
        reuseTimeoutMs: 200
      }
      const host = await findOrStartHost(options)
      trackHost(host.client, host.state.pid)
      const worker = await host.client.request({
        op: 'create',
        name: 'survivor',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const key = host.state.tokenFile
      const backup = join(dir, 'original-key')
      const record = join(dir, HOST_STATE_FILE)
      const makeUnusable = (): void => {
        if (kind === 'hard link') linkSync(key, backup)
        else {
          renameSync(key, backup)
          mkdirSync(key)
        }
      }
      rmSync(record)
      makeUnusable()
      const spawn = vi.fn(() => {
        throw new Error('unexpected replacement host')
      })
      await expect(findOrStartHost({ ...options, spawn })).rejects.toMatchObject({ code: 'identity-unknown' })
      expect(spawn).not.toHaveBeenCalled()
      expect(existsSync(record)).toBe(false)
      if (kind === 'hard link') rmSync(backup)
      else {
        rmSync(key, { recursive: true })
        renameSync(backup, key)
      }
      const same = await findOrStartHost(options)
      trackHost(same.client, same.state.pid)
      expect(same.state).toEqual(host.state)
      expect(await same.client.request({ op: 'census' })).toMatchObject([{ name: 'survivor', pid: worker.pid }])

      await same.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(same.state.pid)
      rmSync(record)
      makeUnusable()
      const fresh = await findOrStartHost(options)
      trackHost(fresh.client, fresh.state.pid)
      expect(fresh.reused).toBe(false)
      expect(fresh.state.socket).not.toBe(host.state.socket)
      expect(existsSync(backup)).toBe(true)
    }
  )

  it('refuses a copied credential from another data folder during both discovery and recorded reuse', async () => {
    // Long paths force the shared fallback on POSIX. Windows pipes are global already.
    const source = join(dir, 'source-' + 'a'.repeat(90))
    const target = join(dir, 'target-' + 'b'.repeat(90))
    const options = { entryPath: entry, env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') } }
    const host = await findOrStartHost({ ...options, userDataDir: source })
    trackHost(host.client, host.state.pid)
    const worker = await host.client.request({
      op: 'create',
      name: 'belongs_to_source',
      cols: 40,
      rows: 6,
      launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: source, env: {}, unsetEnv: [] }
    })
    if (worker.pid) panePids.add(worker.pid)
    mkdirSync(join(target, 'session-host'), { recursive: true })
    const tokenFile = join(realpathSync(target), 'session-host', basename(host.state.tokenFile))
    copyFileSync(host.state.tokenFile, tokenFile)
    const record = join(target, HOST_STATE_FILE)
    const copied = { ...host.state, tokenFile }
    expect(allocateHostSocketPath(target, basename(tokenFile).slice(6), process.platform)).toBe(host.state.socket)
    for (const whole of [false, true]) {
      if (whole) writePrivateFile(record, JSON.stringify(copied))
      await expect(
        findOrStartHost({ ...options, userDataDir: target, reuseTimeoutMs: 100 }).then((result) => {
          trackHost(result.client, result.state.pid)
          return result.state.pid
        })
      ).rejects.toMatchObject({ code: 'identity-unknown', recordPath: join(realpathSync(target), HOST_STATE_FILE) })
      if (whole) expect(readFileSync(record, 'utf8')).toBe(JSON.stringify(copied))
      else expect(existsSync(record)).toBe(false)
    }
    expect(readFileSync(tokenFile)).toEqual(readFileSync(host.state.tokenFile))
    expect(await host.client.request({ op: 'census' })).toMatchObject([{ name: 'belongs_to_source', pid: worker.pid }])
  })

  it.each(['bound', 'unbound'])('protects a healthy worker published while a %s choice is open', async (choice) => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(options)
    trackHost(first.client, first.state.pid)
    const refusal = await findOrStartHost({
      ...options,
      reuseTimeoutMs: 0,
      connect: async () => {
        throw new Error('not answering')
      }
    }).catch((error: SessionHostRefusal) => error)
    if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected refusal for first host')
    let shown = refusal
    if (choice === 'unbound') {
      const list = join(dirname(first.state.tokenFile), 'set-aside.json')
      writeFileSync(list, '[')
      const unreadable = await findOrStartHost(options).catch((e: SessionHostRefusal) => e)
      if (!(unreadable instanceof SessionHostRefusal)) throw new Error('expected an unreadable list')
      expect(unreadable.recoveryTarget).toBeUndefined()
      shown = unreadable
      writeFileSync(list, '[]')
    }
    const second = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: refusal.recoveryTarget
    })
    trackHost(second.client, second.state.pid)
    const worker = await second.client.request({
      op: 'create',
      name: 'published_during_dialog',
      cols: 40,
      rows: 6,
      launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
    })
    if (worker.pid) panePids.add(worker.pid)
    const click = findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: shown.recoveryTarget
    }).then((result) => {
      trackHost(result.client, result.state.pid)
      return result
    })
    if (choice === 'unbound') {
      await expect(click.then((result) => result.state.pid)).rejects.toMatchObject({
        code: 'recovery-unbound',
        canStartFresh: false
      })
      expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(second.state)
    }
    const chosen = await (choice === 'bound' ? click : findOrStartHost(options))
    if (choice === 'unbound') trackHost(chosen.client, chosen.state.pid)
    expect(chosen.state).toEqual(second.state)
    expect(chosen.reused).toBe(true)
    expect(await chosen.client.request({ op: 'census' })).toMatchObject([
      { name: 'published_during_dialog', pid: worker.pid }
    ])
  })

  it('refuses ambiguous discovery and leaves both authenticated hosts available', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(options)
    trackHost(first.client, first.state.pid)
    // Two independently surviving generations without an active record.
    rmSync(join(dir, HOST_STATE_FILE))
    renameSync(first.state.tokenFile, join(dir, 'held-key'))
    const other = await findOrStartHost(options)
    renameSync(join(dir, 'held-key'), first.state.tokenFile)
    trackHost(other.client, other.state.pid)
    rmSync(join(dir, HOST_STATE_FILE))
    const refused = async (): Promise<SessionHostRefusal> => {
      const result = await findOrStartHost({
        ...options,
        spawn: () => {
          throw new Error('unexpected spawn')
        }
      }).catch((error: SessionHostRefusal) => error)
      if (!(result instanceof SessionHostRefusal)) throw new Error('expected ambiguous refusal')
      expect(result).toMatchObject({
        code: 'ambiguous',
        pid: undefined,
        pids: [first.state.pid, other.state.pid].sort((a, b) => a - b)
      })
      return result
    }
    const original = await refused()
    // A changed candidate set with the active record still missing needs its own choice.
    const candidate = join(dir, 'session-host', 'token-111111111111')
    writePrivateFile(candidate, 'extra generation')
    await expect(
      findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery: original.recoveryTarget }).then((r) => {
        trackHost(r.client, r.state.pid)
        return r.reused
      })
    ).rejects.toMatchObject({ code: 'ambiguous' })
    const current = await refused()
    expect(current.recoveryTarget).not.toBe(original.recoveryTarget)
    expect(existsSync(join(dir, HOST_STATE_FILE))).toBe(false)
    for (const host of [first, other]) {
      expect(existsSync(host.state.tokenFile)).toBe(true)
      expect(await host.client.request({ op: 'census' })).toEqual([])
    }
    const explicit = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: current.recoveryTarget
    })
    trackHost(explicit.client, explicit.state.pid)
    expect(explicit.reused).toBe(false)
    const files = readdirSync(join(dir, 'session-host', 'quarantine'))
    for (const host of [first, other]) {
      expect(existsSync(host.state.tokenFile)).toBe(false)
      expect(files.some((file) => file.endsWith(basename(host.state.tokenFile).slice(6) + '.key'))).toBe(true)
      expect(await host.client.request({ op: 'census' })).toEqual([])
    }
  })

  it.each(['host-unreachable', 'identity-unknown', 'credential-unusable'] as const)(
    'preserves the worker through %s refusal, bound quarantine and explicit generation restore',
    async (reason) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const first = await findOrStartHost(options)
      trackHost(first.client, first.state.pid)
      const pane = await first.client.request({
        op: 'create',
        name: 'before_recovery',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (pane.pid) panePids.add(pane.pid)
      const path = join(realpathSync(dir), HOST_STATE_FILE)
      const before = readFileSync(path)
      const token = readFileSync(first.state.tokenFile, 'utf8')
      const folder = join(dir, 'session-host', 'quarantine')
      const read = recordFiles.readPrivateRecord
      const failedRead = vi.spyOn(recordFiles, 'readPrivateRecord').mockImplementation((file, ...args) => {
        if (reason === 'credential-unusable' && file === first.state.tokenFile)
          throw new Error('temporary read failure')
        return read(file, ...args)
      })
      let recoveryTarget: string | undefined
      let elapsed = 0
      try {
        const attempt = findOrStartHost({
          ...options,
          reuseTimeoutMs: 0,
          now: () => elapsed,
          sleep: async (ms) => {
            elapsed += ms
          },
          inspectProcess: async () => (reason === 'host-unreachable' ? 'ours' : 'unknown'),
          connect: async () => {
            throw Object.assign(new Error('absent'), { code: 'ENOENT' })
          }
        })
        await expect(attempt).rejects.toBeInstanceOf(SessionHostRefusal)
        await expect(attempt).rejects.toMatchObject({
          code: reason,
          recordPath: path,
          pid: reason === 'host-unreachable' ? first.state.pid : undefined
        })
        recoveryTarget = await attempt.then(
          () => {
            throw new Error('expected refusal')
          },
          (error: SessionHostRefusal) => error.recoveryTarget
        )
        expect(recoveryTarget).toEqual(expect.any(String))
        expect(readFileSync(path)).toEqual(before)
        expect(existsSync(folder)).toBe(false)
      } finally {
        failedRead.mockRestore()
      }

      const fresh = await findOrStartHost({ ...options, recovery: 'quarantine', expectedRecovery: recoveryTarget })
      trackHost(fresh.client, fresh.state.pid)
      expect(fresh.reused).toBe(false)
      expect(fresh.state.pid).not.toBe(first.state.pid)
      expect(await fresh.client.request({ op: 'census' })).toEqual([])
      const id = basename(first.state.tokenFile).slice(6)
      const files = readdirSync(folder)
      expect(files).toHaveLength(2)
      expect(files[0]).toMatch(new RegExp('^[0-9]+-' + id + '\\.json$'))
      const archived = join(folder, files[0])
      expect(readFileSync(archived)).toEqual(before)
      const archivedKey = archived.replace(/\.json$/, '.key')
      expect(readFileSync(archivedKey, 'utf8')).toBe(token)
      expect(existsSync(first.state.tokenFile)).toBe(false)
      const old = await SessionClient.connect(first.state.socket, token)
      trackHost(old, first.state.pid)
      expect(await old.request({ op: 'census' })).toMatchObject([{ name: 'before_recovery', pid: pane.pid }])

      const currentId = basename(fresh.state.tokenFile).slice(6)
      const restored = await findOrStartHost({ ...options, recovery: { restore: id } })
      trackHost(restored.client, restored.state.pid)
      expect(restored.reused).toBe(true)
      expect(restored.state).toEqual(first.state)
      expect(await restored.client.request({ op: 'census' })).toMatchObject([
        { name: 'before_recovery', pid: pane.pid }
      ])
      await fresh.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(fresh.state.pid)
      rmSync(path)
      const again = await findOrStartHost(options)
      trackHost(again.client, again.state.pid)
      expect(again.state.pid).toBe(first.state.pid)
      expect(existsSync(archived)).toBe(false)
      expect(existsSync(archivedKey)).toBe(false)
      expect(JSON.parse(readFileSync(join(dirname(folder), 'set-aside.json'), 'utf8'))).toEqual([currentId])
      const log = readFileSync(join(dirname(folder), 'host.log'), 'utf8')
      expect(log.split('\n').some((line) => line.includes(id) && line.includes(currentId))).toBe(true)
    }
  )

  it.each(['answers', 'paused'])('restores an active but excluded generation in place (%s)', async (status) => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const original = await findOrStartHost(options)
    trackHost(original.client, original.state.pid)
    const worker = await original.client.request({
      op: 'create',
      name: 'wanted',
      cols: 40,
      rows: 6,
      launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
    })
    if (worker.pid) panePids.add(worker.pid)
    const id = basename(original.state.tokenFile).slice(6)
    const folder = dirname(original.state.tokenFile)
    const state = join(dir, HOST_STATE_FILE)
    const record = readFileSync(state)
    const key = readFileSync(original.state.tokenFile)
    const list = join(folder, 'set-aside.json')
    const excluded = JSON.stringify([id, 'bbbbbbbbbbbb'])
    writePrivateFile(list, excluded)
    const result = findOrStartHost<SessionClient>({
      ...options,
      recovery: { restore: id },
      reuseTimeoutMs: status === 'paused' ? 0 : 3000,
      ...(status === 'paused'
        ? {
            connect: async () => {
              throw new Error('handshake timed out')
            }
          }
        : {})
    })
    if (status === 'paused') {
      await expect(result).rejects.toBeInstanceOf(SessionHostRefusal)
      expect(readFileSync(list, 'utf8')).toBe(excluded)
    } else {
      const restored = await result
      trackHost(restored.client, restored.state.pid)
      expect(restored.state).toEqual(original.state)
      expect(await restored.client.request({ op: 'census' })).toMatchObject([{ name: 'wanted', pid: worker.pid }])
      expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual(['bbbbbbbbbbbb'])
    }
    expect(readFileSync(state)).toEqual(record)
    expect(readFileSync(original.state.tokenFile)).toEqual(key)
    expect(existsSync(join(folder, 'quarantine'))).toBe(false)
    expect(existsSync(join(folder, 'restore-pending.json'))).toBe(false)
  })

  it('uses the ordinary refusal when the requested restore is already active', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const original = await findOrStartHost(options)
    trackHost(original.client, original.state.pid)
    const other = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: await refusedRecordTarget(dir)
    })
    trackHost(other.client, other.state.pid)
    const recovery = { restore: basename(original.state.tokenFile).slice(6) }
    const restored = await findOrStartHost({ ...options, recovery })
    trackHost(restored.client, restored.state.pid)
    expect(restored.state).toEqual(original.state)
    let clock = 0
    const unreachable = {
      ...options,
      connect: async () => {
        throw Object.assign(new Error('fixture endpoint missing'), { code: 'ENOENT' })
      },
      isPidAlive: () => true,
      inspectProcess: async () => 'ours' as const,
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms
      }
    }
    const ordinary = await findOrStartHost(unreachable).catch((error: unknown) => error)
    expect(ordinary).toBeInstanceOf(SessionHostRefusal)
    if (!(ordinary instanceof SessionHostRefusal)) throw new Error('Expected ordinary refusal')
    expect(ordinary).toMatchObject({ code: 'host-unreachable', pid: original.state.pid, canStartFresh: true })
    await expect(findOrStartHost({ ...unreachable, recovery })).rejects.toMatchObject({
      code: ordinary.code,
      message: ordinary.message,
      canStartFresh: true,
      recoveryTarget: ordinary.recoveryTarget,
      pid: ordinary.pid
    })
    expect(JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))).toEqual(original.state)
  })

  it.each(['after-decision', 'after-publish'])('rolls a copied restore journal back locally (%s)', async (phase) => {
    const source = join(dir, 'source-' + 'a'.repeat(75))
    const copy = join(dir, 'copy-' + 'b'.repeat(75))
    const options = {
      userDataDir: source,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const target = await findOrStartHost(options)
    trackHost(target.client, target.state.pid)
    const incumbent = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: await refusedRecordTarget(source)
    })
    trackHost(incumbent.client, incumbent.state.pid)
    for (const [name, host] of [
      ['target', target],
      ['incumbent', incumbent]
    ] as const) {
      const worker = await host.client.request({
        op: 'create',
        name,
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
    }
    const id = basename(target.state.tokenFile).slice(6)
    const folder = dirname(target.state.tokenFile)
    await expect(
      promisify(execFile)(
        process.execPath,
        [
          '--import',
          new URL('./fixtures/interruptArchive.mjs', import.meta.url).href,
          await buildLauncherDriver(),
          source,
          entry,
          join(dir, 'marker'),
          '0'
        ],
        {
          env: {
            ...options.env,
            MC_DRIVER_ARCHIVE: join(folder, 'quarantine'),
            MC_DRIVER_RESTORE_ID: id,
            MC_DRIVER_INTERRUPT: phase
          }
        }
      )
    ).rejects.toMatchObject({ code: 73 })
    const snapshot = (): Record<string, string> =>
      Object.fromEntries(
        readdirSync(source, { recursive: true, encoding: 'utf8' })
          .filter((name) => lstatSync(join(source, name)).isFile())
          .map((name) => [name, readFileSync(join(source, name)).toString('base64')])
      )
    const before = snapshot()
    cpSync(source, copy, { recursive: true })
    const run = findOrStartHost({ ...options, userDataDir: copy })
    await expect(run).rejects.toMatchObject({
      name: 'SessionHostRefusal',
      canStartFresh: true,
      message: expect.stringContaining('another data folder')
    })
    expect(existsSync(join(copy, 'session-host', 'restore-pending.json'))).toBe(false)
    expect(readFileSync(join(folder, 'restore-pending.json'), 'utf8')).not.toContain(source)
    expect(snapshot()).toEqual(before)
    expect(await target.client.request({ op: 'census' })).toMatchObject([{ name: 'target' }])
    expect(await incumbent.client.request({ op: 'census' })).toMatchObject([{ name: 'incumbent' }])
  })

  it.each([
    'unavailable',
    'foreign folder',
    'recordless current',
    ...['after-decision', 'after-list', 'after-record', 'after-key', 'after-target-key', 'after-publish'].map(
      (step) => 'abandon ' + step
    ),
    'abandon interrupted undo',
    'both previously excluded',
    'replay 800ms absence',
    'replay paused',
    'replay operator goes back',
    'replay census timeout',
    'before-decision',
    'after-list',
    'after-record',
    'after-key',
    'after-publish'
  ])('recovers the explicit generation switch (%s)', async (phase) => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const old = await findOrStartHost(options)
    trackHost(old.client, old.state.pid)
    const worker =
      phase === 'replay operator goes back'
        ? await old.client.request({
            op: 'create',
            name: 'preserved',
            cols: 40,
            rows: 6,
            launch: {
              file: process.execPath,
              args: ['-e', 'setInterval(()=>{},60000)'],
              cwd: dir,
              env: {},
              unsetEnv: []
            }
          })
        : undefined
    if (worker?.pid) panePids.add(worker.pid)
    const current = await findOrStartHost({
      ...options,
      recovery: 'quarantine',
      expectedRecovery: await refusedRecordTarget(dir)
    })
    trackHost(current.client, current.state.pid)
    const id = basename(old.state.tokenFile).slice(6),
      currentId = basename(current.state.tokenFile).slice(6)
    const hostDir = dirname(current.state.tokenFile),
      folder = join(hostDir, 'quarantine'),
      path = join(dirname(hostDir), HOST_STATE_FILE)
    const list = join(hostDir, 'set-aside.json')
    const archives = (): Array<[string, Buffer]> =>
      readdirSync(folder)
        .sort()
        .map((name) => [name, readFileSync(join(folder, name))])
    if (phase === 'recordless current') {
      rmSync(path)
      const restored = await findOrStartHost({ ...options, recovery: { restore: id } })
      trackHost(restored.client, restored.state.pid)
      expect(restored.state).toEqual(old.state)
      expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([currentId])
      expect(await current.client.request({ op: 'census' })).toEqual([])
      return
    }
    const snapshot = {
      list: readFileSync(list),
      state: readFileSync(path),
      key: readFileSync(current.state.tokenFile),
      archive: archives()
    }
    if (phase === 'unavailable' || phase === 'foreign folder') {
      if (phase === 'unavailable') {
        await old.client.request({ op: 'shutdown' })
        await waitForTestProcessExit(old.state.pid)
      }
      await expect(
        findOrStartHost({
          ...options,
          reuseTimeoutMs: 0,
          recovery: { restore: id },
          ...(phase === 'foreign folder'
            ? {
                connect: async (socket: string, token: string) => {
                  const client = await SessionClient.connect(socket, token)
                  return {
                    hostInfo: { ...client.hostInfo, folderId: 'different' },
                    close: () => client.close(),
                    acknowledgePublication: () => client.acknowledgePublication()
                  }
                }
              }
            : {})
        })
      ).rejects.toMatchObject({
        name: 'SessionHostRefusal',
        message: expect.stringContaining(id),
        code: 'identity-unknown',
        canStartFresh: false
      })
      expect({
        list: readFileSync(list),
        state: readFileSync(path),
        key: readFileSync(current.state.tokenFile),
        archive: archives()
      }).toEqual(snapshot)
      expect(existsSync(old.state.tokenFile)).toBe(false)
      return
    }
    const driver = await buildLauncherDriver()
    const interrupt = async (fault: string, env: NodeJS.ProcessEnv): Promise<void> => {
      await expect(
        promisify(execFile)(
          process.execPath,
          [
            '--import',
            new URL('./fixtures/interruptArchive.mjs', import.meta.url).href,
            driver,
            dir,
            entry,
            join(dir, 'restore-marker'),
            '0'
          ],
          { timeout: 15000, env: { ...options.env, MC_DRIVER_ARCHIVE: folder, MC_DRIVER_INTERRUPT: fault, ...env } }
        )
      ).rejects.toMatchObject({ code: 73 })
    }
    if (phase === 'both previously excluded') {
      // A second fresh choice stopped after its list write, while the outgoing
      // record and key still occupy their original paths.
      await interrupt('before-record', { MC_DRIVER_QUARANTINE_TARGET: await refusedRecordTarget(dir) })
      expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([id, currentId].sort())
      await interrupt('after-publish', { MC_DRIVER_RESTORE_ID: id })
      await old.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(old.state.pid)
      const resumed = await findOrStartHost(options)
      trackHost(resumed.client, resumed.state.pid)
      expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([id, currentId].sort())
      expect(resumed.reused).toBe(false)
      expect(await current.client.request({ op: 'census' })).toEqual([])
      return
    }
    const interruptedUndo = phase === 'abandon interrupted undo'
    await interrupt(
      phase === 'replay operator goes back'
        ? 'after-decision'
        : phase.startsWith('replay ')
          ? 'after-record'
          : interruptedUndo
            ? 'after-publish'
            : phase.replace('abandon ', ''),
      { MC_DRIVER_RESTORE_ID: id }
    )
    if (phase.startsWith('replay ')) {
      const pending = join(hostDir, 'restore-pending.json')
      const manifest = (): unknown => ({
        journal: readFileSync(pending),
        list: readFileSync(list),
        archive: archives(),
        state: existsSync(path)
      })
      const before = manifest()
      const start = performance.now()
      const replayOptions = {
        ...options,
        reuseTimeoutMs: phase === 'replay 800ms absence' ? 4000 : 450,
        connect: async (socket: string, token: string, budget?: number) => {
          if (socket === old.state.socket) {
            if (phase === 'replay paused' || (phase === 'replay operator goes back' && process.platform === 'win32'))
              throw new Error('handshake timed out')
            if (phase === 'replay 800ms absence' && performance.now() - start < 800)
              throw Object.assign(new Error('endpoint missing'), { code: 'ENOENT' })
          }
          const client = await SessionClient.connect(socket, token, undefined, budget)
          if (phase === 'replay census timeout' && socket === old.state.socket) client.close()
          return client
        }
      }
      if (phase === 'replay operator goes back') {
        const suspend = process.platform !== 'win32'
        if (suspend) process.kill(old.state.pid, 'SIGSTOP')
        try {
          const paused = { ...replayOptions, reuseTimeoutMs: 100 }
          const hung = await findOrStartHost(paused).catch((error: unknown) => error)
          const recovery = { abandonRestore: id }
          expect(JSON.parse(readFileSync(path, 'utf8')).pid).toBe(current.state.pid)
          expect(hung).toMatchObject({
            code: 'restore-target-unreachable',
            canStartFresh: false,
            pid: old.state.pid,
            restoreTarget: { id, pid: old.state.pid, endpoint: old.state.socket },
            recovery,
            expectedRecovery: expect.stringMatching(/^[0-9a-f]{64}$/)
          })
          if (!(hung instanceof SessionHostRefusal)) throw new Error('Expected journal refusal')
          for (const message of [/retry/i, /go back/i, /sessions/i, /fresh/i, /quit/i])
            expect(hung.message).toMatch(message)
          for (const choice of [
            { recovery: 'quarantine' as const },
            { recovery: { abandonRestore: currentId } },
            { recovery, expectedRecovery: 'stale-dialog' }
          ]) {
            await expect(findOrStartHost({ ...paused, ...choice })).rejects.toMatchObject({
              code: hung.code,
              expectedRecovery: hung.expectedRecovery
            })
            expect(manifest()).toEqual(before)
          }
          const back = await findOrStartHost({ ...replayOptions, recovery, expectedRecovery: hung.expectedRecovery })
          trackHost(back.client, back.state.pid)
          expect(back.state).toEqual(current.state)
          expect(readFileSync(join(hostDir, 'host.log'), 'utf8')).toMatch(new RegExp('Operator abandoned.*' + id, 'i'))
          expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([id])
        } finally {
          if (suspend) process.kill(old.state.pid, 'SIGCONT')
        }
        const resumed = await findOrStartHost(options)
        trackHost(resumed.client, resumed.state.pid)
        expect(resumed.state).toEqual(current.state)
        const switched = await findOrStartHost({ ...options, recovery: { restore: id } })
        trackHost(switched.client, switched.state.pid)
        expect(switched.state).toEqual(old.state)
        expect(await switched.client.request({ op: 'census' })).toMatchObject([{ name: 'preserved', pid: worker!.pid }])
      } else if (phase === 'replay 800ms absence') {
        const resumed = await findOrStartHost(replayOptions)
        trackHost(resumed.client, resumed.state.pid)
        expect(resumed.state).toEqual(old.state)
      } else {
        await expect(findOrStartHost(replayOptions)).rejects.toMatchObject({
          name: 'SessionHostRefusal',
          canStartFresh: false,
          message: expect.stringMatching(/retry/i)
        })
        expect(manifest()).toEqual(before)
        expect(existsSync(join(hostDir, 'restore-abandoning.json'))).toBe(false)
      }
      return
    }
    if (phase.startsWith('abandon ')) {
      if (phase === 'abandon after-decision') {
        await old.client.request({ op: 'shutdown' })
        await waitForTestProcessExit(old.state.pid)
      }
      if (interruptedUndo) await interrupt('after-key', { MC_DRIVER_ABSENT_SOCKET: old.state.socket })
      const resumed = await findOrStartHost({
        ...options,
        reuseTimeoutMs: 1500,
        connect: async (socket, token, ms) => {
          const target = !interruptedUndo && socket === old.state.socket
          if (target && phase !== 'abandon after-list')
            throw Object.assign(new Error('Absent endpoint'), { code: 'ENOENT' })
          const client = await SessionClient.connect(socket, token, undefined, ms)
          if (target) {
            const info = { ...client.hostInfo, publicationPending: true as const }
            vi.spyOn(client, 'hostInfo', 'get').mockReturnValue(info)
          }
          return client
        }
      })
      trackHost(resumed.client, resumed.state.pid)
      expect(resumed.state).toEqual(current.state)
      expect({
        list: readFileSync(list),
        state: readFileSync(path),
        key: readFileSync(current.state.tokenFile),
        archive: archives()
      }).toEqual(snapshot)
      expect(existsSync(old.state.tokenFile)).toBe(false)
      expect(existsSync(join(hostDir, 'restore-pending.json'))).toBe(false)
      expect(existsSync(join(hostDir, 'restore-abandoning.json'))).toBe(false)
      expect(readFileSync(join(hostDir, 'host.log'), 'utf8')).toMatch(
        new RegExp('abandoned.*' + id + '.*no longer answers', 'i')
      )
      expect(await resumed.client.request({ op: 'census' })).toEqual([])
      return
    }
    const resumed = await findOrStartHost(options)
    trackHost(resumed.client, resumed.state.pid)
    const committed = phase !== 'before-decision'
    expect(resumed.state).toEqual(committed ? old.state : current.state)
    expect(JSON.parse(readFileSync(list, 'utf8'))).toEqual([committed ? currentId : id])
    expect(existsSync(current.state.tokenFile)).toBe(!committed)
    expect(existsSync(old.state.tokenFile)).toBe(committed)
    const archivedId = committed ? currentId : id
    expect(readdirSync(folder).sort()).toEqual([
      expect.stringContaining(archivedId + '.json'),
      expect.stringContaining(archivedId + '.key')
    ])
    expect(await current.client.request({ op: 'census' })).toEqual([])
    expect(await old.client.request({ op: 'census' })).toEqual([])
  })
  it.each(['retry', 'bound fresh', 'direct fresh', 'changed candidates'])(
    'binds the damaged-record choice to its candidates (%s)',
    async (choice) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const first = await findOrStartHost(options)
      trackHost(first.client, first.state.pid)
      const worker = await first.client.request({
        op: 'create',
        name: 'before_choice',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      const record = join(dir, HOST_STATE_FILE)
      const folder = dirname(first.state.tokenFile)
      const obstruction = join(folder, 'quarantine')
      writeFileSync(record, '{')
      let target: string | undefined
      if (choice !== 'direct fresh') {
        writeFileSync(obstruction, 'busy')
        const refusal = await findOrStartHost(options).catch((e: SessionHostRefusal) => e)
        if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected an archive refusal')
        expect(refusal.code).toBe('archive-unavailable')
        expect(refusal.recoveryTarget).toEqual(expect.any(String))
        target = refusal.recoveryTarget
        renameSync(obstruction, join(dir, 'saved-obstruction'))
      }
      if (choice === 'changed candidates') writePrivateFile(join(folder, 'token-001234abcdef'), 'absent')
      const result = await findOrStartHost({
        ...options,
        recovery: choice === 'retry' ? undefined : 'quarantine',
        expectedRecovery: target
      })
      trackHost(result.client, result.state.pid)
      if (choice === 'retry' || choice === 'changed candidates') {
        expect(result.state).toEqual(first.state)
        expect(await result.client.request({ op: 'census' })).toMatchObject([
          { name: 'before_choice', pid: worker.pid }
        ])
        return
      }
      expect(result.reused).toBe(false)
      expect(JSON.parse(readFileSync(join(folder, 'set-aside.json'), 'utf8'))).toContain(
        basename(first.state.tokenFile).slice(6)
      )
      await result.client.request({ op: 'shutdown' })
      await waitForTestProcessExit(result.state.pid)
      rmSync(record)
      const next = await findOrStartHost(options)
      trackHost(next.client, next.state.pid)
      expect(next.reused).toBe(false)
      expect(await first.client.request({ op: 'census' })).toMatchObject([{ name: 'before_choice', pid: worker.pid }])
    }
  )

  it('remembers every candidate of a bound recordless fresh choice when the silent host recovers', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    const first = await findOrStartHost(options)
    trackHost(first.client, first.state.pid)
    const worker = await first.client.request({
      op: 'create',
      name: 'silent_worker',
      cols: 40,
      rows: 6,
      launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
    })
    if (worker.pid) panePids.add(worker.pid)
    const path = join(dir, HOST_STATE_FILE)
    rmSync(path)
    const absentId = 'abcd12340000'
    writePrivateFile(join(dirname(first.state.tokenFile), 'token-' + absentId), 'unused')
    const silent = {
      ...options,
      reuseTimeoutMs: 100,
      connect: async (socket: string, token: string, budget?: number) => {
        if (socket === first.state.socket) throw new Error('host did not answer')
        return SessionClient.connect(socket, token, undefined, budget)
      }
    }
    const refusal = await findOrStartHost(silent).catch((error: SessionHostRefusal) => error)
    if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected a refusal')
    expect(refusal.code).toBe('identity-unknown')
    const next = await findOrStartHost({ ...silent, recovery: 'quarantine', expectedRecovery: refusal.recoveryTarget })
    trackHost(next.client, next.state.pid)
    await next.client.request({ op: 'shutdown' })
    await waitForTestProcessExit(next.state.pid)
    rmSync(path)
    const again = await findOrStartHost(options)
    trackHost(again.client, again.state.pid)
    expect(again.reused).toBe(false)
    expect(await first.client.request({ op: 'census' })).toMatchObject([{ name: 'silent_worker', pid: worker.pid }])
    expect(JSON.parse(readFileSync(join(dirname(first.state.tokenFile), 'set-aside.json'), 'utf8'))).toEqual(
      [basename(first.state.tokenFile).slice(6), absentId].sort()
    )
  })

  it.each(['before-record', 'after-record', 'after-key'])(
    'honors the whole set-aside decision when the launcher exits %s',
    async (phase) => {
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const path = join(dir, HOST_STATE_FILE)
      const first = await findOrStartHost(options)
      trackHost(first.client, first.state.pid)
      const hosts = [first]
      if (phase === 'after-key') {
        rmSync(path)
        renameSync(first.state.tokenFile, join(dir, 'held-key'))
        const other = await findOrStartHost(options)
        trackHost(other.client, other.state.pid)
        hosts.push(other)
        renameSync(join(dir, 'held-key'), first.state.tokenFile)
        rmSync(path)
      }
      const refusal = await findOrStartHost(
        phase === 'after-key'
          ? options
          : {
              ...options,
              reuseTimeoutMs: 0,
              connect: async () => {
                throw new Error('unreachable')
              }
            }
      ).catch((error: SessionHostRefusal) => error)
      if (!(refusal instanceof SessionHostRefusal)) throw new Error('expected a refusal')
      const folder = dirname(first.state.tokenFile)
      const driver = await buildLauncherDriver()
      const preload = new URL('./fixtures/interruptArchive.mjs', import.meta.url).href
      await expect(
        promisify(execFile)(process.execPath, ['--import', preload, driver, dir, entry, join(dir, 'marker'), '0'], {
          timeout: 15000,
          env: {
            ...options.env,
            MC_DRIVER_QUARANTINE_TARGET: refusal.recoveryTarget,
            MC_DRIVER_ARCHIVE: join(folder, 'quarantine'),
            MC_DRIVER_INTERRUPT: phase
          }
        })
      ).rejects.toMatchObject({ code: 73 })
      const ids = hosts.map((host) => basename(host.state.tokenFile).slice(6)).sort()
      if (phase === 'after-record') renameSync(join(folder, 'quarantine'), join(dir, 'archive-backup'))
      const again = await findOrStartHost(options)
      trackHost(again.client, again.state.pid)
      expect(again.reused).toBe(false)
      expect(JSON.parse(readFileSync(join(folder, 'set-aside.json'), 'utf8'))).toEqual(ids)
      for (const host of hosts) expect(await host.client.request({ op: 'census' })).toEqual([])
    }
  )

  it.each(['in-place', 'forward', 'go-back'])(
    'flushes both directories in a fresh process after a held %s barrier',
    async (mode) => {
      const env = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      const options = { userDataDir: dir, entryPath: entry, env }
      const target = await findOrStartHost(options)
      trackHost(target.client, target.state.pid)
      const id = basename(target.state.tokenFile).slice(6),
        folder = dirname(target.state.tokenFile)
      const driver = await buildLauncherDriver()
      const run = (fault: string, choice: NodeJS.ProcessEnv = {}): Promise<{ stdout: string; stderr: string }> =>
        promisify(execFile)(
          process.execPath,
          [
            '--import',
            new URL('./fixtures/interruptArchive.mjs', import.meta.url).href,
            driver,
            dir,
            entry,
            join(dir, 'handshake'),
            '0'
          ],
          { env: { ...env, MC_DRIVER_ARCHIVE: join(folder, 'quarantine'), MC_DRIVER_INTERRUPT: fault, ...choice } }
        )
      let selected = target
      const restore: NodeJS.ProcessEnv = { MC_DRIVER_RESTORE_ID: id }
      if (mode === 'in-place') {
        await expect(
          run('before-record', { MC_DRIVER_QUARANTINE_TARGET: await refusedRecordTarget(dir) })
        ).rejects.toMatchObject({ code: 73 })
      } else {
        const incumbent = await findOrStartHost({
          ...options,
          recovery: 'quarantine',
          expectedRecovery: await refusedRecordTarget(dir)
        })
        trackHost(incumbent.client, incumbent.state.pid)
        if (mode === 'go-back') {
          selected = incumbent
          await expect(run('after-publish', restore)).rejects.toMatchObject({ code: 73 })
          const bytes = readFileSync(join(folder, 'restore-pending.json'))
          restore.MC_DRIVER_ABANDON_BINDING = createHash('sha256').update(bytes).digest('hex')
        }
      }
      await expect(run(mode === 'in-place' ? 'hold-list-flush' : 'hold-marker-flush', restore)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('restore-committed-pending')
      })
      expect(existsSync(join(folder, 'restore-pending.json'))).toBe(false)
      expect(existsSync(join(folder, 'restore-operator-abandoning.json'))).toBe(false)
      const { stdout } = await run('trace-barrier')
      const lines = stdout.trim().split(/\r?\n/)
      expect(JSON.parse(lines.pop()!)).toEqual({ reused: true, pid: selected.state.pid })
      expect(lines).toEqual(['flushed ' + folder, 'flushed ' + dirname(folder)])
    }
  )

  async function buildLauncherDriver(): Promise<string> {
    const file = join(dir, 'driver.cjs')
    await build({
      entryPoints: [fileURLToPath(new URL('./fixtures/launchDriver.ts', import.meta.url))],
      outfile: file,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      packages: 'external',
      tsconfig: 'tsconfig.node.json'
    })
    return file
  }

  it.skipIf(process.platform === 'win32').each(['intact', 'temp lock removed'])(
    'two launcher processes with different temp roots share the long-folder lock (%s)',
    async (mode) => {
      const driver = await buildLauncherDriver()
      const longDir = join(dir, 'data'.repeat(30))
      const temps = mkdtempSync('/tmp/mc-lock-')
      const marker = (id: string): string => join(dir, id + '.pid')
      const start = async (id: string, pause: number): Promise<{ pid: number; reused: boolean }> => {
        const tmp = join(temps, id)
        mkdirSync(tmp)
        const result = await promisify(execFile)(
          process.execPath,
          [driver, longDir, entry, marker(id), String(pause), id === 'a' ? 'hold-handshake' : 'contend'],
          {
            env: { ...process.env, TMPDIR: tmp, NODE_PATH: join(process.cwd(), 'node_modules') },
            timeout: 15000
          }
        )
        return JSON.parse(result.stdout)
      }
      let first: ReturnType<typeof start> | undefined
      try {
        first = start('a', 1000)
        await expect.poll(() => Number(readFileSync(marker('a'), 'utf8')), { timeout: 5000 }).toBeGreaterThan(0)
        const folder = join(longDir, 'session-host')
        const oldLock = allocateHostSocketPath(
          folder,
          'lock-' + recordFiles.hostFolderId(folder).slice(0, 24),
          process.platform
        )
        if (mode === 'temp lock removed') rmSync(oldLock, { force: true })
        const contender = start('b', 0)
        await expect.poll(() => existsSync(marker('b') + '.starting')).toBe(true)
        await new Promise((resolve) => setTimeout(resolve, 250))
        const enteredEarly = existsSync(marker('b'))
        writeFileSync(marker('a') + '.resume', '1')
        const [a, b] = await Promise.all([first, contender])
        expect(enteredEarly).toBe(false)
        expect(b).toEqual({ pid: a.pid, reused: true })
        expect(a.reused).toBe(false)
      } finally {
        writeFileSync(marker('a') + '.resume', '1')
        await first?.catch(() => {})
        const pids = new Set(
          ['a', 'b'].filter((id) => existsSync(marker(id))).map((id) => Number(readFileSync(marker(id), 'utf8')))
        )
        for (const pid of pids) killTestHost(pid)
        await removeHostTestDirectory(temps, pids)
      }
    }
  )

  it('never returns a client when publication was delayed past retirement', async () => {
    const attempt = findOrStartHost({
      userDataDir: dir,
      entryPath: entry,
      publicationTimeoutMs: 1200,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
      connect: async (path, token, budget) => {
        const client = await SessionClient.connect(path, token, undefined, budget)
        trackHost(client, client.hostInfo.hostPid)
        await new Promise((done) => setTimeout(done, 1600))
        return client
      }
    })
    await expect(attempt).rejects.toThrow(/disconnected|publication|expired/i)
  })

  it('re-adopts the acknowledged generation with its original token after losing the reply', async () => {
    const options = {
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    }
    let credential: string | undefined
    await expect(
      findOrStartHost({
        ...options,
        connect: async (socket, token, budget) => {
          const client = await SessionClient.connect(socket, token, undefined, budget)
          trackHost(client, client.hostInfo.hostPid)
          const acknowledge = client.acknowledgePublication.bind(client)
          client.acknowledgePublication = async () => {
            await acknowledge()
            credential = token
            throw new Error('test dropped the accepted reply')
          }
          return client
        }
      })
    ).rejects.toThrow('test dropped the accepted reply')
    const state: HostState = JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))
    expect(readFileSync(state.tokenFile, 'utf8')).toBe(credential)
    const adopted = await findOrStartHost(options)
    trackHost(adopted.client, adopted.state.pid)
    expect(adopted.reused).toBe(true)
    expect(adopted.state).toEqual(state)
    expect(adopted.client.hostInfo.publicationPending).toBeUndefined()
    expect(await adopted.client.request({ op: 'census' })).toEqual([])
  })

  it('requires publication before a terminal can be created and awaits the acknowledgement after the state write', async () => {
    const stateFile = join(dir, HOST_STATE_FILE)
    const result = await findOrStartHost({
      userDataDir: dir,
      entryPath: entry,
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
      connect: async (path, token, budget) => {
        const client = await SessionClient.connect(path, token, undefined, budget)
        trackHost(client, client.hostInfo.hostPid)
        await expect(
          client.request({
            op: 'create',
            name: 'premature',
            cols: 40,
            rows: 6,
            launch: { file: process.execPath, args: ['-v'], env: {}, unsetEnv: [], cwd: dir }
          })
        ).rejects.toThrow(/publication/i)
        const ack = client.acknowledgePublication.bind(client)
        vi.spyOn(client, 'acknowledgePublication').mockImplementation(async () => {
          expect(JSON.parse(readFileSync(stateFile, 'utf8')).pid).toBe(client.hostInfo.hostPid)
          await ack()
        })
        return client
      }
    })
    expect(result.client.acknowledgePublication).toHaveBeenCalledOnce()
    expect(await result.client.request({ op: 'census' })).toEqual([])
  })

  it.each([false, true])(
    'discovers and acknowledges the sole pending host after its publisher exits before writing state (attempt explicit restore: %s)',
    async (attemptRestore) => {
      const driver = await buildLauncherDriver()
      const marker = join(dir, 'unpublished.pid')
      const userDataDir = join(dir, 'crash')
      const parent = spawn(process.execPath, [driver, userDataDir, entry, marker, '60000'], {
        stdio: 'ignore',
        env: {
          ...process.env,
          NODE_PATH: join(process.cwd(), 'node_modules'),
          MC_DRIVER_STARTUP_TIMEOUT: '2000',
          MC_DRIVER_LEASE_MS: '5000'
        }
      })
      const exited = once(parent, 'exit')
      let pid: number | undefined
      try {
        await expect.poll(() => Number(readFileSync(marker, 'utf8')), { timeout: 9000 }).toBeGreaterThan(0)
        pid = Number(readFileSync(marker, 'utf8'))
        parent.kill('SIGKILL')
        await exited
        expect(existsSync(join(userDataDir, HOST_STATE_FILE))).toBe(false)
        if (attemptRestore) {
          const folder = join(userDataDir, 'session-host')
          const key = readdirSync(folder).find((name) => name.startsWith('token-'))!
          const restore = findOrStartHost({ userDataDir, recovery: { restore: key.slice(6) } })
          await expect(restore).rejects.toMatchObject({
            name: 'SessionHostRefusal',
            canStartFresh: false,
            message: expect.stringMatching(/never published.*holds no sessions/i)
          })
          expect(existsSync(join(userDataDir, HOST_STATE_FILE))).toBe(false)
          expect(existsSync(join(folder, 'restore-pending.json'))).toBe(false)
          expect(existsSync(join(folder, 'set-aside.json'))).toBe(false)
          expect(existsSync(join(folder, key))).toBe(true)
        }
        const next = await findOrStartHost({
          userDataDir,
          entryPath: entry,
          env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
        })
        trackHost(next.client, next.state.pid)
        expect(next.reused).toBe(true)
        expect(next.state.pid).toBe(pid)
        expect(await next.client.request({ op: 'census' })).toEqual([])
        expect(readdirSync(join(userDataDir, 'session-host')).filter((name) => name.startsWith('token-'))).toHaveLength(
          1
        )
      } finally {
        if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
        await exited
        if (pid) hostPids.add(pid)
      }
    }
  )

  it.each(['recover', 'expire'])(
    'publisher killed after the atomic write and before acknowledgement: %s',
    async (outcome) => {
      const marker = join(dir, 'written.pid')
      const options = {
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      }
      const parent = spawn(process.execPath, [await buildLauncherDriver(), dir, entry, marker, '60000', 'written'], {
        stdio: 'ignore',
        env: { ...options.env, MC_DRIVER_LEASE_MS: '3000' }
      })
      const exited = once(parent, 'exit')
      try {
        await expect.poll(() => existsSync(marker), { timeout: 10000 }).toBe(true)
        const state: HostState = JSON.parse(readFileSync(join(dir, HOST_STATE_FILE), 'utf8'))
        hostPids.add(state.pid)
        parent.kill('SIGKILL')
        await exited
        if (outcome === 'expire') {
          await waitForTestProcessExit(state.pid)
          expect(existsSync(state.tokenFile)).toBe(true)
        } else {
          const restored = await findOrStartHost(options)
          trackHost(restored.client, restored.state.pid)
          expect(restored.reused).toBe(true)
          expect(restored.state.pid).toBe(state.pid)
          await new Promise((done) => setTimeout(done, 3100))
          expect(await restored.client.request({ op: 'census' })).toEqual([])
        }
      } finally {
        if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL')
        await exited
      }
    }
  )

  it('an acknowledged worker survives its publisher and its lease while publication encounters a locked state file', async () => {
    const marker = join(dir, 'published')
    const stateFile = join(dir, HOST_STATE_FILE)
    const env = {
      ...process.env,
      NODE_PATH: join(process.cwd(), 'node_modules'),
      MC_DRIVER_LEASE_MS: '4000',
      MC_STATE: stateFile,
      MC_LOCK: marker + '.locked'
    }
    // Start the locker first. The publisher waits for its marker between the atomic write and the acknowledgement.
    const locker =
      process.platform === 'win32'
        ? spawn(
            'powershell.exe',
            [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              `
          $ErrorActionPreference='Stop'
          $deadline=[Diagnostics.Stopwatch]::StartNew()
          do {
            try { $file=[IO.File]::Open($env:MC_STATE,'Open','Read','None'); break }
            catch [IO.IOException] { if ($deadline.ElapsedMilliseconds -ge 10000) { throw }; Start-Sleep -Milliseconds 10 }
          } while ($true)
          try { [IO.File]::WriteAllText($env:MC_LOCK,'locked'); Start-Sleep -Milliseconds 1000 }
          finally { $file.Dispose() }
        `
            ],
            { env, stdio: 'ignore', windowsHide: true }
          )
        : spawn(
            process.execPath,
            [
              '-e',
              `
          const fs=require('node:fs'), p=process.env.MC_STATE
          const t=setInterval(()=>{ if (fs.existsSync(p)) { clearInterval(t); fs.chmodSync(p,0);
            fs.writeFileSync(process.env.MC_LOCK,'locked'); setTimeout(()=>fs.chmodSync(p,0o600),1000) } },10)
        `
            ],
            { env, stdio: 'ignore' }
          )
    const unlocked = once(locker, 'exit')
    const parent = spawn(process.execPath, [await buildLauncherDriver(), dir, entry, marker, '60000', 'locked'], {
      env,
      stdio: 'ignore'
    })
    const exited = once(parent, 'exit')
    try {
      await expect.poll(() => existsSync(marker), { timeout: 12000 }).toBe(true)
      const { state, workerPid } = JSON.parse(readFileSync(marker, 'utf8'))
      hostPids.add(state.pid)
      panePids.add(workerPid)
      expect(parent.kill('SIGKILL')).toBe(true)
      await exited
      expect(await unlocked).toEqual([0, null])
      await new Promise((done) => setTimeout(done, 4100))
      const next = await findOrStartHost({ userDataDir: dir, entryPath: entry, env })
      trackHost(next.client, next.state.pid)
      expect(next.reused).toBe(true)
      expect(next.state).toEqual(state)
      expect(await next.client.request({ op: 'census' })).toMatchObject([
        { name: 'published_worker', pid: workerPid, dead: false }
      ])
    } finally {
      for (const child of [locker, parent])
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await Promise.all([exited, unlocked])
    }
  })

  it('handles a TCP reset from a stopped test host on the runner socket', async () => {
    const accepted = new Promise<Socket>((done) => testHostOwner.once('connection', done))
    const peer = createConnection((testHostOwner.address() as AddressInfo).port, '127.0.0.1')
    try {
      const [runnerSocket] = await Promise.all([accepted, once(peer, 'connect')])
      // Observe close without installing an error listener on behalf of the runner.
      const closed = new Promise<boolean>((done) => runnerSocket.once('close', done))
      peer.resetAndDestroy()
      expect(await closed).toBe(true)
    } finally {
      peer.destroy()
    }
  })

  it('an interrupted test runner retires its published host and pane', async () => {
    const owner = spawn(
      process.execPath,
      [
        '-e',
        "const server=require('node:net').createServer(); server.listen(0,'127.0.0.1',()=>console.log(server.address().port))"
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    )
    const exited = once(owner, 'exit')
    try {
      const [data] = await once(owner.stdout!, 'data')
      const port = Number(data.toString())
      expect(port).toBeGreaterThan(0)
      await buildTestHost(entry, port)
      const result = await findOrStartHost({
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      })
      trackHost(result.client, result.state.pid)
      const pane = await result.client.request({
        op: 'create',
        name: 'owned',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: dir, env: {}, unsetEnv: [] }
      })
      if (pane.pid) panePids.add(pane.pid)
      owner.kill('SIGKILL')
      await exited
      await waitForTestProcessExit(result.state.pid)
      await waitForTestProcessExit(pane.pid!)
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL')
      await exited
    }
  })

  it.for(['same spelling', 'different case'])(
    'serializes two concurrent cold launchers with %s on one physical folder',
    async (spelling, ctx) => {
      const data = join(dir, 'UserData')
      mkdirSync(data)
      const other = spelling === 'different case' ? join(dir, 'userdata') : data
      if (!existsSync(other)) ctx.skip('case-sensitive test volume')
      const nodeEnv = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }

      const start = async (userDataDir: string): Promise<FindOrStartHostResult> => {
        const result = await findOrStartHost({ userDataDir, entryPath: entry, env: nodeEnv })
        trackHost(result.client, result.state.pid)
        return result
      }
      const results = await Promise.allSettled([start(data), start(other)])
      const [a, b] = results.map((result) => {
        if (result.status === 'rejected') throw result.reason
        return result.value
      })

      expect(a.state).toEqual(b.state)
      expect([a.reused, b.reused].sort()).toEqual([false, true])
      expect(JSON.parse(readFileSync(join(data, HOST_STATE_FILE), 'utf8'))).toEqual(a.state)
      const worker = await a.client.request({
        op: 'create',
        name: 'same_fleet',
        cols: 40,
        rows: 6,
        launch: { file: process.execPath, args: ['-e', 'setInterval(()=>{},60000)'], cwd: data, env: {}, unsetEnv: [] }
      })
      if (worker.pid) panePids.add(worker.pid)
      expect(await b.client.request({ op: 'census' })).toMatchObject([{ name: 'same_fleet', pid: worker.pid }])
      if (spelling === 'different case') {
        // A preceding launcher could publish the local key using the caller's casing.
        const legacy = { ...a.state, tokenFile: a.state.tokenFile.replace('UserData', 'userdata') }
        writePrivateFile(join(data, HOST_STATE_FILE), JSON.stringify(legacy))
        const reopened = await start(other)
        expect(reopened.state.pid).toBe(a.state.pid)
      }
      expect(existsSync(join(data, 'session-host', 'quarantine'))).toBe(false)
      const tokens = readdirSync(join(data, 'session-host')).filter((f) => f.startsWith('token-'))
      expect(tokens).toHaveLength(1)
    }
  )

  it('includes bounded stderr in the error and removes the created token when a fresh host dies on startup', async () => {
    const userDataDir = join(dir, 'dies-on-startup')
    const hostDir = join(userDataDir, 'session-host')
    const dying = fileURLToPath(new URL('./fixtures/dieOnStartup.cjs', import.meta.url))
    const nodeEnv = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }

    const err = await findOrStartHost({ userDataDir, entryPath: dying, env: nodeEnv }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).toContain('KNOWN_STARTUP_FAILURE')
    expect(existsSync(hostDir)).toBe(true)
    expect(readdirSync(hostDir).filter((f) => f.startsWith('token-'))).toEqual([])
  })

  it('starts and answers a census when host.log cannot be written', async () => {
    const userDataDir = join(dir, 'unwritable-log')
    const hostDir = join(userDataDir, 'session-host')
    mkdirSync(join(hostDir, 'host.log'), { recursive: true })
    const nodeEnv = { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
    const started = await findOrStartHost({ userDataDir, entryPath: entry, env: nodeEnv })
    trackHost(started.client, started.state.pid)
    expect(await started.client.request({ op: 'census' })).toEqual([])
  })
  it.skipIf(process.platform === 'win32')(
    'killSession waits for a program saving for 3.2 seconds on SIGHUP',
    async () => {
      const { client, state } = await findOrStartHost({
        userDataDir: dir,
        entryPath: entry,
        env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') }
      })
      trackHost(client, state.pid)
      const fixture = join(dir, 'slow exit.cjs')
      writeFileSync(
        fixture,
        "process.on('SIGHUP', () => setTimeout(() => process.exit(0), 3200)); console.log('ARMED'); setInterval(() => {}, 10000)"
      )
      const api = createHostTmuxApi(client)
      await api.newDetachedSession('slow', dir, [process.execPath, fixture].map(posixShellQuote).join(' '))
      const worker = await api.paneIdentity('slow')
      if (worker?.pid) panePids.add(worker.pid)
      await expect.poll(() => api.capturePane('slow', 10), { timeout: 5000 }).toContain('ARMED')
      await expect(api.killSession('slow')).resolves.toBeUndefined()
      expect(await client.request({ op: 'census' })).toEqual([])
    }
  )
})
