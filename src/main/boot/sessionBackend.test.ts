import { describe, expect, it, vi } from 'vitest'
import { SessionHostRefusal } from '../sessionhost/launcher'
import { chooseHostRecovery, HostRecoveryQuit, type HostRefusalFacts } from './hostRecovery'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { createBootLogger, type BootFields } from './bootLog'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  HOST_RECOVERY_ROUNDS,
  loadHostModules,
  readGenerationAges,
  readSetAsideIds,
  SET_ASIDE_RETRY_MS,
  wireSessionBackend,
  type HostModules
} from './sessionBackend'

function fakeHost(): { modules: HostModules; client: object; api: object; viewer: object } {
  const client = { name: 'client' }
  const api = { name: 'api' }
  const viewer = { name: 'viewer' }
  const modules = {
    findOrStartHost: vi.fn(async () => ({ client })),
    createHostTmuxApi: vi.fn(() => api),
    createHostViewerPty: vi.fn(() => viewer)
  } as unknown as HostModules
  return { modules, client, api, viewer }
}

const base = { userDataDir: '/data/vibechemy-dev-host', mainDir: '/app/out/main', socket: 'vibechemy-dev' }

describe('wireSessionBackend', () => {
  it('on tmux loads nothing, installs nothing and returns no viewer factory', async () => {
    const loadHost = vi.fn()
    const setSessionBackend = vi.fn()
    await expect(wireSessionBackend({ ...base, kind: 'tmux', setSessionBackend, loadHost })).resolves.toBeUndefined()
    expect(loadHost).not.toHaveBeenCalled()
    expect(setSessionBackend).not.toHaveBeenCalled()
  })

  it('on host finds or starts the host, installs its backend and returns a factory over the same client', async () => {
    const { modules, client, api, viewer } = fakeHost()
    const setSessionBackend = vi.fn()
    const factory = await wireSessionBackend({
      ...base,
      kind: 'host',
      setSessionBackend,
      loadHost: async () => modules
    })
    expect(modules.findOrStartHost).toHaveBeenCalledWith({ userDataDir: base.userDataDir, mainDir: base.mainDir })
    expect(modules.createHostTmuxApi).toHaveBeenCalledWith(client, { socket: 'vibechemy-dev' })
    expect(setSessionBackend).toHaveBeenCalledWith(api)
    expect(factory).toBeTypeOf('function')
    expect(factory!('mc_a_b', 120, 40)).toBe(viewer)
    expect(modules.createHostViewerPty).toHaveBeenCalledWith(client, 'mc_a_b', { cols: 120, rows: 40 })
  })

  it('surfaces a launcher error and installs nothing', async () => {
    const { modules } = fakeHost()
    vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(new Error('host pid 4242 is still running'))
    const setSessionBackend = vi.fn()
    await expect(
      wireSessionBackend({ ...base, kind: 'host', setSessionBackend, loadHost: async () => modules })
    ).rejects.toThrow('host pid 4242 is still running')
    expect(setSessionBackend).not.toHaveBeenCalled()
  })

  describe('on a typed launcher refusal', () => {
    const refusal = (): SessionHostRefusal =>
      new SessionHostRefusal('host-unreachable', 'unreachable', '/data/session-host.json', 4242)
    const plain = { userDataDir: base.userDataDir, mainDir: base.mainDir }

    it('asks once and retries plainly when told to retry', async () => {
      const { modules, api } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refusal())
      const chooseRecovery = vi.fn(async () => 'retry' as const)
      const setSessionBackend = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend,
        chooseRecovery,
        loadHost: async () => modules
      })
      expect(chooseRecovery).toHaveBeenCalledWith({
        code: 'host-unreachable',
        message: 'unreachable',
        recordPath: '/data/session-host.json',
        pid: 4242,
        canStartFresh: false
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([[plain], [plain]])
      expect(setSessionBackend).toHaveBeenCalledWith(api)
    })

    it('keeps asking while the refusal stands and the answer is retry', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refusal()).mockRejectedValueOnce(refusal())
      const chooseRecovery = vi.fn(async () => 'retry' as const)
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        chooseRecovery,
        loadHost: async () => modules
      })
      expect(chooseRecovery).toHaveBeenCalledTimes(2)
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(3)
    })

    it('starts fresh with the record quarantined when told to', async () => {
      const { modules, api } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refusal())
      const setSessionBackend = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend,
        chooseRecovery: async () => 'quarantine',
        loadHost: async () => modules
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([[plain], [{ ...plain, recovery: 'quarantine' }]])
      expect(setSessionBackend).toHaveBeenCalledWith(api)
    })

    it('binds the fresh start to the generation the operator was shown', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(
        new SessionHostRefusal('ambiguous', 'two hosts', '/data/session-host.json', undefined, {
          pids: [4242, 4343],
          recoveryTarget: 'digest-shown'
        })
      )
      const chooseRecovery = vi.fn(async () => 'quarantine' as const)
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        chooseRecovery,
        loadHost: async () => modules
      })
      expect(chooseRecovery).toHaveBeenCalledWith(
        expect.objectContaining({ pids: [4242, 4343], recoveryTarget: 'digest-shown' })
      )
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([
        [plain],
        [{ ...plain, recovery: 'quarantine', expectedRecovery: 'digest-shown' }]
      ])
    })

    it('shows each new refusal when the situation changes under the choice, until a choice is accepted', async () => {
      const { modules, api } = fakeHost()
      const changed = (target: string): SessionHostRefusal =>
        new SessionHostRefusal('identity-unknown', `state ${target}`, '/data/session-host.json', undefined, {
          recoveryTarget: target
        })
      vi.mocked(modules.findOrStartHost)
        .mockRejectedValueOnce(changed('a'))
        .mockRejectedValueOnce(changed('b'))
        .mockRejectedValueOnce(changed('c'))
      const chooseRecovery = vi.fn(async () => 'quarantine' as const)
      const setSessionBackend = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend,
        chooseRecovery,
        loadHost: async () => modules
      })
      expect(
        chooseRecovery.mock.calls.map((call) => (call as unknown as [HostRefusalFacts])[0].recoveryTarget)
      ).toEqual(['a', 'b', 'c'])
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([
        [plain],
        [{ ...plain, recovery: 'quarantine', expectedRecovery: 'a' }],
        [{ ...plain, recovery: 'quarantine', expectedRecovery: 'b' }],
        [{ ...plain, recovery: 'quarantine', expectedRecovery: 'c' }]
      ])
      expect(setSessionBackend).toHaveBeenCalledWith(api)
    })

    it('ends with a quit, without another launcher call, when the operator picks neither', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refusal())
      const setSessionBackend = vi.fn()
      const failure = await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend,
        chooseRecovery: async () => 'quit',
        loadHost: async () => modules
      }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(HostRecoveryQuit)
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(1)
      expect(setSessionBackend).not.toHaveBeenCalled()
    })

    it(`stops after ${HOST_RECOVERY_ROUNDS} answered refusals and surfaces the last one`, async () => {
      const { modules } = fakeHost()
      let n = 0
      vi.mocked(modules.findOrStartHost).mockImplementation(async () => {
        n += 1
        if (n > HOST_RECOVERY_ROUNDS * 4) throw new Error('the loop is unbounded')
        throw new SessionHostRefusal('identity-unknown', `state ${n}`, '/data/session-host.json', undefined, {
          recoveryTarget: `t${n}`
        })
      })
      const chooseRecovery = vi.fn(async () => 'quarantine' as const)
      const setSessionBackend = vi.fn()
      await expect(
        wireSessionBackend({ ...base, kind: 'host', setSessionBackend, chooseRecovery, loadHost: async () => modules })
      ).rejects.toThrow(`state ${HOST_RECOVERY_ROUNDS + 1}`)
      expect(chooseRecovery).toHaveBeenCalledTimes(HOST_RECOVERY_ROUNDS)
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(HOST_RECOVERY_ROUNDS + 1)
      expect(setSessionBackend).not.toHaveBeenCalled()
    })

    it('surfaces an ordinary error from the fresh start without asking again', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost)
        .mockRejectedValueOnce(refusal())
        .mockRejectedValueOnce(new Error('spawn failed'))
      const chooseRecovery = vi.fn(async () => 'quarantine' as const)
      await expect(
        wireSessionBackend({
          ...base,
          kind: 'host',
          setSessionBackend: vi.fn(),
          chooseRecovery,
          loadHost: async () => modules
        })
      ).rejects.toThrow('spawn failed')
      expect(chooseRecovery).toHaveBeenCalledTimes(1)
    })

    it('never asks about an ordinary launcher error', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(new Error('spawn failed'))
      const chooseRecovery = vi.fn(async () => 'quarantine' as const)
      await expect(
        wireSessionBackend({
          ...base,
          kind: 'host',
          setSessionBackend: vi.fn(),
          chooseRecovery,
          loadHost: async () => modules
        })
      ).rejects.toThrow('spawn failed')
      expect(chooseRecovery).not.toHaveBeenCalled()
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(1)
    })

    it('surfaces the refusal when no chooser is given', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refusal())
      await expect(
        wireSessionBackend({ ...base, kind: 'host', setSessionBackend: vi.fn(), loadHost: async () => modules })
      ).rejects.toBeInstanceOf(SessionHostRefusal)
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(1)
    })

    it('on tmux never asks', async () => {
      const chooseRecovery = vi.fn()
      const loadHost = vi.fn()
      await wireSessionBackend({ ...base, kind: 'tmux', setSessionBackend: vi.fn(), chooseRecovery, loadHost })
      expect(chooseRecovery).not.toHaveBeenCalled()
      expect(loadHost).not.toHaveBeenCalled()
    })
  })

  describe('MC_SESSION_HOST_RECOVERY=restore:<id>', () => {
    const plain = { userDataDir: base.userDataDir, mainDir: base.mainDir }
    const restore = { ...plain, recovery: { restore: '0123456789ab' } }
    const recoveryEnv = { MC_SESSION_HOST_RECOVERY: 'restore:0123456789ab' }

    it("hands the launcher's restore option the generation id", async () => {
      const { modules, api } = fakeHost()
      const setSessionBackend = vi.fn()
      await wireSessionBackend({ ...base, kind: 'host', setSessionBackend, recoveryEnv, loadHost: async () => modules })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([[restore]])
      expect(setSessionBackend).toHaveBeenCalledWith(api)
    })

    it('names the refused restore to the chooser, and retries once more without it', async () => {
      const { modules } = fakeHost()
      const refused = (): SessionHostRefusal =>
        new SessionHostRefusal('credential-unusable', 'bad key', '/data/session-host.json')
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(refused()).mockRejectedValueOnce(refused())
      const chooseRecovery = vi.fn<(refusal: HostRefusalFacts) => Promise<'retry'>>(async () => 'retry')
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        recoveryEnv,
        chooseRecovery,
        loadHost: async () => modules
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([[restore], [plain], [plain]])
      expect(chooseRecovery.mock.calls.map(([facts]) => facts.restoreId)).toEqual(['0123456789ab', undefined])
    })

    it('goes back to the previous host through the launcher, bound to the pending restore shown, without the restore', async () => {
      const { modules, api } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(
        new SessionHostRefusal('restore-target-unreachable', 'no answer', '/data/session-host.json', 4242, {
          restoreTarget: { id: '0123456789ab', pid: 4242, endpoint: '/data/x.sock' },
          recovery: { abandonRestore: '0123456789ab' },
          expectedRecovery: 'binding-1'
        })
      )
      const setSessionBackend = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend,
        recoveryEnv,
        chooseRecovery: async () => 'abandon',
        loadHost: async () => modules
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([
        [restore],
        [{ ...plain, recovery: { abandonRestore: '0123456789ab' }, expectedRecovery: 'binding-1' }]
      ])
      expect(setSessionBackend).toHaveBeenCalledWith(api)
    })

    it('treats an abandon answer to a refusal that offers no go-back as a retry', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(
        new SessionHostRefusal('restore-committed-pending', 'pending', '/data/session-host.json')
      )
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        chooseRecovery: async () => 'abandon',
        loadHost: async () => modules
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([[plain], [plain]])
    })

    it('with quarantine set against a refusal that offers no fresh start, asks once instead of retrying on its behalf', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValue(
        new SessionHostRefusal('archive-unavailable', 'held', '/data/session-host.json')
      )
      const env = { MC_SESSION_HOST_RECOVERY: 'quarantine' }
      const ask = vi.fn(async () => 1)
      await expect(
        wireSessionBackend({
          ...base,
          kind: 'host',
          setSessionBackend: vi.fn(),
          recoveryEnv: env,
          chooseRecovery: (refusal) => chooseHostRecovery(refusal, { env, logPath: '/data/host.log', ask }),
          loadHost: async () => modules
        })
      ).rejects.toBeInstanceOf(HostRecoveryQuit)
      expect(modules.findOrStartHost).toHaveBeenCalledTimes(1)
      expect(ask).toHaveBeenCalledTimes(1)
    })

    it('drops the restore for a fresh start', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValueOnce(
        new SessionHostRefusal('identity-unknown', 'refused', '/data/session-host.json', undefined, {
          recoveryTarget: 't'
        })
      )
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        recoveryEnv,
        chooseRecovery: async () => 'quarantine',
        loadHost: async () => modules
      })
      expect(vi.mocked(modules.findOrStartHost).mock.calls).toEqual([
        [restore],
        [{ ...plain, recovery: 'quarantine', expectedRecovery: 't' }]
      ])
    })

    it.each(['restore:XYZ', 'abandon-restore:0123456789ab'])(
      'refuses to start on %j, before loading the host',
      async (value) => {
        const loadHost = vi.fn()
        await expect(
          wireSessionBackend({
            ...base,
            kind: 'host',
            setSessionBackend: vi.fn(),
            recoveryEnv: { MC_SESSION_HOST_RECOVERY: value },
            loadHost
          })
        ).rejects.toThrow('MC_SESSION_HOST_RECOVERY must be "quarantine" or "restore:<id>"')
        expect(loadHost).not.toHaveBeenCalled()
      }
    )

    it('on tmux reads nothing, malformed or not', async () => {
      const loadHost = vi.fn()
      await expect(
        wireSessionBackend({
          ...base,
          kind: 'tmux',
          setSessionBackend: vi.fn(),
          recoveryEnv: { MC_SESSION_HOST_RECOVERY: 'restore:XYZ' },
          loadHost
        })
      ).resolves.toBeUndefined()
      expect(loadHost).not.toHaveBeenCalled()
    })
  })

  describe('the boot log of set-aside generations', () => {
    const event = (id: string): BootFields => ({
      event: 'session-host-set-aside',
      id,
      restore: `MC_SESSION_HOST_RECOVERY=restore:${id}`,
      when: 'for one start'
    })
    const summaryOf = (count: number, newest: string): BootFields => ({
      event: 'session-host-set-aside-list',
      count,
      list: join(base.userDataDir, 'session-host', 'set-aside.json'),
      newest,
      restore: 'MC_SESSION_HOST_RECOVERY=restore:<id>',
      when: 'for one start'
    })

    it('at each start states what is already set aside, then logs each generation the start set aside', async () => {
      const { modules } = fakeHost()
      const lists = [['aaaaaaaaaaaa'], ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc']]
      const readSetAside = vi.fn(() => lists.shift()!)
      const log = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside,
        readAges: () => new Map(),
        log,
        loadHost: async () => modules
      })
      expect(readSetAside).toHaveBeenCalledWith(base.userDataDir)
      expect(log.mock.calls).toEqual([[summaryOf(1, 'aaaaaaaaaaaa')], [event('bbbbbbbbbbbb')], [event('cccccccccccc')]])
    })

    it('states the summary before the launcher acts, and logs the generations even when the start then fails', async () => {
      const { modules } = fakeHost()
      const order: string[] = []
      vi.mocked(modules.findOrStartHost).mockImplementationOnce(async () => {
        order.push('launcher')
        throw new Error('spawn failed')
      })
      const lists = [['aaaaaaaaaaaa'], ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']]
      const log = vi.fn((fields: BootFields) => order.push(String(fields.event)))
      await expect(
        wireSessionBackend({
          ...base,
          kind: 'host',
          setSessionBackend: vi.fn(),
          readSetAside: () => lists.shift()!,
          readAges: () => new Map(),
          log,
          loadHost: async () => modules
        })
      ).rejects.toThrow('spawn failed')
      expect(order).toEqual(['session-host-set-aside-list', 'launcher', 'session-host-set-aside'])
    })

    /** A list reader that answers from a script, one entry per call. */
    const scripted = (...answers: (string[] | null)[]): (() => string[] | null) => {
      const queue = [...answers]
      return () => {
        if (!queue.length) throw new Error('read the list more often than scripted')
        return queue.shift()!
      }
    }

    it('retries one failed final read, and still logs the generation this start set aside', async () => {
      const { modules } = fakeHost()
      const log = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside: scripted(['aaaaaaaaaaaa'], null, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']),
        readAges: () => new Map(),
        setAsideRetryMs: [0],
        log,
        loadHost: async () => modules
      })
      expect(log.mock.calls).toEqual([[summaryOf(1, 'aaaaaaaaaaaa')], [event('bbbbbbbbbbbb')]])
    })

    it('retries one failed first read, and states the summary before the launcher acts', async () => {
      const { modules } = fakeHost()
      const order: string[] = []
      vi.mocked(modules.findOrStartHost).mockImplementationOnce(async () => {
        order.push('launcher')
        return { client: {} } as never
      })
      const log = vi.fn((fields: BootFields) => order.push(String(fields.event)))
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside: scripted(null, ['aaaaaaaaaaaa'], ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']),
        readAges: () => new Map(),
        setAsideRetryMs: [0],
        log,
        loadHost: async () => modules
      })
      expect(log.mock.calls).toEqual([[summaryOf(1, 'aaaaaaaaaaaa')], [event('bbbbbbbbbbbb')]])
      expect(order).toEqual(['session-host-set-aside-list', 'launcher', 'session-host-set-aside'])
    })

    it('waits between attempts on the default schedule, and gives up after it', async () => {
      const { modules } = fakeHost()
      const read = vi.fn(() => null)
      const started = Date.now()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside: read,
        readAges: () => new Map(),
        log: vi.fn(),
        loadHost: async () => modules
      })
      expect(read).toHaveBeenCalledTimes(2 * (SET_ASIDE_RETRY_MS.length + 1))
      expect(Date.now() - started).toBeGreaterThanOrEqual(2 * SET_ASIDE_RETRY_MS.reduce((a, b) => a + b, 0) - 20)
    })

    it('when the first read fails on every attempt, writes the summary from the state after the start', async () => {
      const { modules } = fakeHost()
      const order: string[] = []
      vi.mocked(modules.findOrStartHost).mockImplementationOnce(async () => {
        order.push('launcher')
        return { client: {} } as never
      })
      const log = vi.fn((fields: BootFields) => order.push(String(fields.event)))
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside: scripted(null, null, ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']),
        readAges: () => new Map([['bbbbbbbbbbbb', 2]]),
        setAsideRetryMs: [0],
        log,
        loadHost: async () => modules
      })
      expect(log.mock.calls).toEqual([[summaryOf(2, 'bbbbbbbbbbbb,aaaaaaaaaaaa')]])
      expect(order).toEqual(['launcher', 'session-host-set-aside-list'])
    })

    it('when the first read fails on every attempt, still writes that summary when the start fails, and nothing if every read fails', async () => {
      const { modules } = fakeHost()
      vi.mocked(modules.findOrStartHost).mockRejectedValue(new Error('spawn failed'))
      const log = vi.fn()
      const wire = (readSetAside: () => string[] | null): Promise<unknown> =>
        wireSessionBackend({
          ...base,
          kind: 'host',
          setSessionBackend: vi.fn(),
          readSetAside,
          readAges: () => new Map(),
          setAsideRetryMs: [0],
          log,
          loadHost: async () => modules
        })
      await expect(wire(scripted(null, null, ['aaaaaaaaaaaa']))).rejects.toThrow('spawn failed')
      expect(log.mock.calls).toEqual([[summaryOf(1, 'aaaaaaaaaaaa')]])
      log.mockClear()
      await expect(wire(() => null)).rejects.toThrow('spawn failed')
      expect(log).not.toHaveBeenCalled()
    })

    it('says nothing about an empty list', async () => {
      const { modules } = fakeHost()
      const log = vi.fn()
      await wireSessionBackend({
        ...base,
        kind: 'host',
        setSessionBackend: vi.fn(),
        readSetAside: () => [],
        log,
        loadHost: async () => modules
      })
      expect(log).not.toHaveBeenCalled()
    })

    it('reaches the persistent boot log file through the real logger, list reader and ages', async () => {
      const root = mkdtempSync(join(tmpdir(), 'mc-bootlog-'))
      try {
        const hostDir = join(root, 'session-host')
        mkdirSync(join(hostDir, 'quarantine'), { recursive: true })
        writeFileSync(join(hostDir, 'set-aside.json'), '["aaaaaaaaaaaa","bbbbbbbbbbbb"]\n')
        writeFileSync(join(hostDir, 'quarantine', '1764300000000-aaaaaaaaaaaa.key'), 'k')
        writeFileSync(join(hostDir, 'token-bbbbbbbbbbbb'), 'k')
        utimesSync(join(hostDir, 'quarantine', '1764300000000-aaaaaaaaaaaa.key'), 2000, 2000)
        utimesSync(join(hostDir, 'token-bbbbbbbbbbbb'), 1000, 1000)
        const { modules } = fakeHost()
        vi.mocked(modules.findOrStartHost).mockImplementationOnce(async () => {
          writeFileSync(join(hostDir, 'set-aside.json'), '["aaaaaaaaaaaa","bbbbbbbbbbbb","cccccccccccc"]\n')
          return { client: {} } as never
        })
        const bootLogFile = join(root, 'boot.log')
        await wireSessionBackend({
          ...base,
          userDataDir: root,
          kind: 'host',
          setSessionBackend: vi.fn(),
          log: createBootLogger(bootLogFile, { now: () => new Date('2026-11-28T10:00:00.000Z') }),
          loadHost: async () => modules
        })
        expect(readFileSync(bootLogFile, 'utf8')).toBe(
          `2026-11-28T10:00:00.000Z event=session-host-set-aside-list count=2 list=${join(hostDir, 'set-aside.json')} newest=aaaaaaaaaaaa,bbbbbbbbbbbb restore=MC_SESSION_HOST_RECOVERY=restore:<id> when="for one start"\n` +
            '2026-11-28T10:00:00.000Z event=session-host-set-aside id=cccccccccccc restore=MC_SESSION_HOST_RECOVERY=restore:cccccccccccc when="for one start"\n'
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it('ages each generation by its newest file in the host folder, quarantine and retired', () => {
      const root = mkdtempSync(join(tmpdir(), 'mc-ages-'))
      try {
        const hostDir = join(root, 'session-host')
        expect(readGenerationAges(root)).toEqual(new Map())
        mkdirSync(join(hostDir, 'quarantine'), { recursive: true })
        mkdirSync(join(hostDir, 'retired'))
        const files: [string, number][] = [
          [join(hostDir, 'token-aaaaaaaaaaaa'), 1000],
          [join(hostDir, 'quarantine', '1764300000000-aaaaaaaaaaaa.key'), 3000],
          [join(hostDir, 'retired', 'bbbbbbbbbbbb.json'), 2000],
          [join(hostDir, 'set-aside.json'), 9000],
          [join(hostDir, 'host.log'), 9000]
        ]
        for (const [file, seconds] of files) {
          writeFileSync(file, 'x')
          utimesSync(file, seconds, seconds)
        }
        expect(readGenerationAges(root)).toEqual(
          new Map([
            ['aaaaaaaaaaaa', 3_000_000],
            ['bbbbbbbbbbbb', 2_000_000]
          ])
        )
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })

    it("reads the launcher's list: none yet, a list, or one it cannot read", () => {
      const root = mkdtempSync(join(tmpdir(), 'mc-setaside-'))
      try {
        expect(readSetAsideIds(root)).toEqual([])
        mkdirSync(join(root, 'session-host'))
        writeFileSync(join(root, 'session-host', 'set-aside.json'), '["aaaaaaaaaaaa","bbbbbbbbbbbb"]\n')
        expect(readSetAsideIds(root)).toEqual(['aaaaaaaaaaaa', 'bbbbbbbbbbbb'])
        writeFileSync(join(root, 'session-host', 'set-aside.json'), '["aaaa')
        expect(readSetAsideIds(root)).toBeNull()
        writeFileSync(join(root, 'session-host', 'set-aside.json'), '{"ids":[]}')
        expect(readSetAsideIds(root)).toBeNull()
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    })
  })

  it('loads the real host modules on demand', async () => {
    const modules = await loadHostModules()
    expect(modules.findOrStartHost).toBeTypeOf('function')
    expect(modules.inspectRecordedHost).toBeTypeOf('function')
    expect(modules.createHostTmuxApi).toBeTypeOf('function')
    expect(modules.createHostViewerPty).toBeTypeOf('function')
  })

  it('hands onHostControl a census/shutdown/identity handle on host and never calls it on tmux', async () => {
    const onTmux = vi.fn()
    await wireSessionBackend({
      ...base,
      kind: 'tmux',
      setSessionBackend: vi.fn(),
      onHostControl: onTmux,
      loadHost: vi.fn()
    })
    expect(onTmux).not.toHaveBeenCalled()

    const request = vi.fn(async (cmd: { op: string }) => {
      if (cmd.op === 'census') {
        return [
          { name: 'a', dead: false },
          { name: 'b', dead: true },
          { name: 'c', dead: false, stopping: true },
          { name: 'd', dead: false }
        ]
      }
      return null
    })
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const client = { hostInfo: { hostPid: 9876, startedAt: 1, protocol: 3 }, closed, request }
    const state = { socket: '\\\\.\\pipe\\vc-host-aabbccddeeff', tokenFile: '/t', pid: 9876, startedAt: 1 }
    const inspectRecordedHost = vi.fn(async () => 'not-ours' as const)
    const modules = {
      findOrStartHost: vi.fn(async () => ({ client, state })),
      inspectRecordedHost,
      createHostTmuxApi: vi.fn(() => ({})),
      createHostViewerPty: vi.fn(() => ({}))
    } as unknown as HostModules
    let alive = true
    const received: Array<Parameters<NonNullable<Parameters<typeof wireSessionBackend>[0]['onHostControl']>>[0]> = []
    await wireSessionBackend({
      ...base,
      kind: 'host',
      setSessionBackend: vi.fn(),
      onHostControl: (control) => received.push(control),
      isPidAlive: () => alive,
      loadHost: async () => modules
    })
    expect(received).toHaveLength(1)
    expect(received[0].pid).toBe(9876)
    expect(received[0].closed).toBe(closed)
    expect(received[0].isClosed()).toBe(false)
    resolveClosed()
    await closed
    expect(received[0].isClosed()).toBe(true)

    await expect(received[0].livePaneCount(2500)).resolves.toBe(2)
    expect(request).toHaveBeenCalledWith({ op: 'census' }, 2500)
    await expect(received[0].shutdown(4000)).resolves.toBeUndefined()
    expect(request).toHaveBeenCalledWith({ op: 'shutdown' }, 4000)

    // When PID is alive, delegates to launcher's inspectRecordedHost seam.
    await expect(received[0].inspectProcess()).resolves.toBe('not-ours')
    expect(inspectRecordedHost).toHaveBeenCalledWith(9876, state.socket)

    // When PID is gone, returns 'gone' without shelling out.
    inspectRecordedHost.mockClear()
    alive = false
    await expect(received[0].inspectProcess()).resolves.toBe('gone')
    expect(inspectRecordedHost).not.toHaveBeenCalled()
  })
})
