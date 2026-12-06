import { describe, expect, it, vi, type Mock } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import { addWorktree } from './worktree'
import { ControlPlane } from '../control/ControlPlane'
import { ProjectStore } from '../projects/ProjectStore'
import type { MergeService } from '../git/MergeService'
import type { ContextProvider } from '../context/ContextProvider'
import { createHostTmuxApi, type HostApiClient } from './hostTmuxApi'
import { StartupExitError } from './startup'
import type { HostLaunch } from '@shared/launch/types'

vi.mock('./worktree', () => ({
  isGitRepo: vi.fn(async () => true),
  currentRef: vi.fn(async () => 'main'),
  addWorktree: vi.fn(async () => {}),
  provisionNodeModules: vi.fn(async () => {})
}))

function fixture(): {
  db: ReturnType<typeof openDatabase>
  spawn: Mock<TmuxApi['newDetachedSession']>
  manager: SessionManager
  prepare: Mock<(id: string) => Promise<Record<string, string>>>
  kill: Mock<TmuxApi['killSession']>
  has: Mock<TmuxApi['hasSession']>
} {
  const db = openDatabase(':memory:')
  const spawn = vi.fn<TmuxApi['newDetachedSession']>(async () => {})
  const kill = vi.fn<TmuxApi['killSession']>(async () => {})
  const has = vi.fn<TmuxApi['hasSession']>(async () => false)
  const tmux = {
    newDetachedSession: spawn,
    isPaneLive: async () => true,
    capturePane: async () => '',
    killSession: kill,
    hasSession: has
  } as unknown as TmuxApi
  const context = { prepare: async () => {} } as unknown as ContextProvider
  const registry = PresetRegistry.from([
    { id: 'claude-opus', name: 'Default', command: 'claude', args: [], env: {} },
    { id: 'profile-p1', name: 'Work', command: 'claude', args: [], env: {}, claudeProfileId: 'p1' },
    {
      id: 'profile-p1-orch',
      name: 'Lead',
      command: 'claude',
      args: ['--mcp-config', '/fixture/mcp'],
      env: {},
      claudeProfileId: 'p1',
      isOrchestrator: true
    }
  ])
  const manager = new SessionManager(db, registry, tmux, context)
  manager.startupOverrides = { durationMs: 0 }
  manager.accountIdentity = () => 'default@example.com'
  const prepare = vi.fn<(id: string) => Promise<Record<string, string>>>(async () => ({
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/fixture/profiles/p1',
    CLAUDE_CONFIG_DIR: '/fixture/profiles/p1/config'
  }))
  manager.prepareClaudeProfile = prepare
  return { db, spawn, manager, prepare, kill, has }
}

describe('every Claude profile spawn goes through preparation', () => {
  it.each([['--continue'], ['-c'], ['--resume=abc'], ['--fork-session'], ['--resume', 'not-a-uuid']])(
    'refuses custom conversation selectors before worktree creation: %j',
    async (...args) => {
      const db = openDatabase(':memory:')
      const manager = new SessionManager(
        db,
        PresetRegistry.from([{ id: 'custom-test', name: 'Test', command: 'claude', args, env: {} }]),
        {} as TmuxApi,
        { prepare: async () => {} } as unknown as ContextProvider
      )
      vi.mocked(addWorktree).mockClear()
      try {
        await expect(manager.spawn('custom-test', tmpdir(), null, { isolate: true })).rejects.toThrow(
          'Custom Claude chip conversation arguments'
        )
        expect(addWorktree).not.toHaveBeenCalled()
      } finally {
        db.close()
      }
    }
  )
  it('refuses a failed profile preparation before creating an isolated worktree or session row', async () => {
    const { db, manager, spawn, prepare } = fixture()
    vi.mocked(addWorktree).mockClear()
    try {
      prepare.mockRejectedValueOnce(new Error('config lock busy'))
      await expect(manager.spawn('profile-p1', tmpdir(), null, { isolate: true })).rejects.toThrow(
        'Claude profile "p1" could not be prepared: config lock busy.'
      )
      expect(addWorktree).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual({ count: 0 })
    } finally {
      db.close()
    }
  })

  it('preserves the actionable profile error through MCP even with an exhausted pty table', async () => {
    const { db, manager, spawn, prepare } = fixture()
    const error =
      'Claude profile "Work Claude" (p1) could not be prepared: ENOSPC: no space left on device. Free disk space and retry.'
    prepare.mockRejectedValueOnce(new Error(error))
    vi.spyOn(manager, 'headroom').mockResolvedValue({ ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 })
    const cp = new ControlPlane(manager, {} as MergeService, new ProjectStore(db), () => {})
    try {
      await expect(cp.spawnWorker({ presetId: 'profile-p1', cwd: tmpdir() })).rejects.toThrow(new Error(error))
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })

  it.each(['worker', 'lead', 'sign-in', 'failover'] as const)(
    '%s gets both env values and persists its actual profile',
    async (route) => {
      const { db, manager, spawn, prepare } = fixture()
      try {
        const preset = route === 'sign-in' ? 'claude-opus' : route === 'worker' ? 'profile-p1' : 'profile-p1-orch'
        const row = await manager.spawn(preset, tmpdir(), null, {
          ...(route === 'sign-in' ? { claudeProfileId: 'p1', argsOverride: [] } : {}),
          ...(route === 'failover' ? { argsPrepend: ['--resume'] } : {}),
          openingPrompt: ''
        })
        expect(prepare).toHaveBeenCalledWith('p1')
        expect(spawn.mock.calls[0][2]).toContain('CLAUDE_CONFIG_DIR=/fixture/profiles/p1/config')
        expect(spawn.mock.calls[0][2]).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR=/fixture/profiles/p1')
        expect(manager.rowById(row.id)?.accountProfileId).toBe('p1')
        expect(row.accountEmail).toBeNull()
        if (route === 'failover') expect(spawn.mock.calls[0][2]).toMatch(/--mcp-config \/fixture\/mcp .*--resume$/)
      } finally {
        db.close()
      }
    }
  )
  it('leaves default launches unchanged and refuses spawn if profile preparation fails', async () => {
    const { db, manager, spawn, prepare } = fixture()
    try {
      const row = await manager.spawn('claude-opus', tmpdir(), null)
      expect(prepare).not.toHaveBeenCalled()
      expect(spawn.mock.calls[0][2]).not.toContain('CLAUDE_CONFIG_DIR=')
      expect(row.accountEmail).toBe('default@example.com')
      expect(row.accountProfileId).toBeNull()
      prepare.mockRejectedValueOnce(new Error('config lock busy'))
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow(
        'Claude profile "p1" could not be prepared: config lock busy.'
      )
      expect(spawn).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })
  it('counts a spawn as using its account from the moment it selects it until it ends, on every way out', async () => {
    const { db, manager, spawn, prepare } = fixture()
    try {
      const panes = (id: string): number => manager.accountInUse(id).panes
      expect(panes('p1')).toBe(0)
      // Waiting in its preparation: no session row exists yet, the account is already in use.
      let resume!: () => void
      prepare.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resume = () => done({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/f/p1', CLAUDE_CONFIG_DIR: '/f/p1/config' })
          })
      )
      // The host start is slow too: the row exists but is still starting.
      let started!: () => void
      spawn.mockImplementationOnce(() => new Promise<void>((done) => (started = done)))
      const first = manager.spawn('profile-p1', tmpdir(), null)
      expect(panes('p1')).toBe(1)
      expect(panes('p2')).toBe(0)
      resume()
      await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
      expect(manager.list()).toHaveLength(0) // a starting pane is not listed yet
      expect(panes('p1')).toBe(1) // ...but still counted, once
      started()
      await first
      expect(panes('p1')).toBe(1) // now a live pane
      // A failed preparation and a failed start both release their reservation.
      prepare.mockRejectedValueOnce(new Error('config lock busy'))
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow('config lock busy')
      spawn.mockRejectedValueOnce(new Error('host refused'))
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow('host refused')
      expect(manager.accountInUse('p1')).toEqual({ panes: 1, unconfirmed: 0 })
    } finally {
      db.close()
    }
  })

  it.each([
    ['the stop throws and the pane cannot be looked up', 'throws', 'throws'],
    // The host forgets a session whose program it could not stop: a later lookup finding nothing proves nothing.
    ['the stop throws although no pane is found afterwards', 'throws', 'gone'],
    ['the stop never answers', 'hangs', 'gone'],
    ['the stop answered but the pane is still there', 'ok', 'there'],
    ['the stop answered but the pane cannot be looked up', 'ok', 'throws']
  ] as const)('Windows: holds the account after a failed start when %s, until restart', async (_case, stop, after) => {
    const { db, manager, spawn, kill, has } = fixture()
    try {
      manager.platform = 'win32'
      manager.stopConfirmMs = 20
      spawn.mockRejectedValueOnce(new Error('host connection lost'))
      if (stop === 'throws') kill.mockRejectedValueOnce(new Error('host connection lost'))
      if (stop === 'hangs') kill.mockImplementationOnce(() => new Promise<void>(() => {}))
      if (after === 'throws') has.mockRejectedValueOnce(new Error('host connection lost'))
      if (after === 'there') has.mockResolvedValueOnce(true)
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow('host connection lost')
      expect(manager.accountInUse('p1')).toEqual({ panes: 0, unconfirmed: 1 })
      expect(manager.accountInUse('p2')).toEqual({ panes: 0, unconfirmed: 0 })
    } finally {
      db.close()
    }
  })

  it('Windows: releases the account after a failed start whose stop returned and left no pane, or that never reached the host', async () => {
    const { db, manager, spawn, prepare, kill, has } = fixture()
    try {
      manager.platform = 'win32'
      // The program exited at once; the host answers the stop of a session it no longer has with success.
      spawn.mockRejectedValueOnce(new Error('the program exited'))
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow('the program exited')
      expect(kill).toHaveBeenCalledTimes(1)
      expect(has).toHaveBeenCalledTimes(1)
      expect(manager.accountInUse('p1')).toEqual({ panes: 0, unconfirmed: 0 })
      prepare.mockRejectedValueOnce(new Error('config lock busy'))
      await expect(manager.spawn('profile-p1', tmpdir(), null)).rejects.toThrow('config lock busy')
      expect(manager.accountInUse('p1')).toEqual({ panes: 0, unconfirmed: 0 })
    } finally {
      db.close()
    }
  })

  it.each([
    ['darwin', 'profile-p1', 'throws'],
    ['darwin', 'profile-p1', 'returns'],
    ['linux', 'profile-p1', 'throws'],
    ['linux', 'profile-p1', 'returns'],
    ['win32', 'claude-opus', 'throws'],
    ['win32', 'claude-opus', 'returns']
  ] as const)(
    'a failed start on %s (%s) does what it did before: one best-effort stop that %s, no lookup, nothing held',
    async (platform, preset, stop) => {
      const { db, manager, spawn, kill, has } = fixture()
      try {
        manager.platform = platform
        manager.stopConfirmMs = 20
        spawn.mockRejectedValueOnce(new Error('host connection lost'))
        if (stop === 'throws') kill.mockRejectedValueOnce(new Error('host connection lost'))
        // A lookup, if one were made, would find the pane still there.
        has.mockResolvedValue(true)
        await expect(manager.spawn(preset, tmpdir(), null)).rejects.toThrow('host connection lost')
        expect(kill).toHaveBeenCalledTimes(1)
        expect(has).not.toHaveBeenCalled()
        expect(manager.accountInUse('p1')).toEqual({ panes: 0, unconfirmed: 0 })
      } finally {
        db.close()
      }
    }
  )

  it.each([
    ['times out in the host, which then forgets the session', 'held'],
    ['succeeds', 'released']
  ] as const)(
    'Windows, through the host adapter: after a failed startup check, a stop that %s leaves the account %s',
    async (stop, outcome) => {
      const { db, manager } = fixture()
      const census: { name: string; serial: number; dead: boolean; stopping: boolean }[] = []
      const ops: string[] = []
      const client: HostApiClient = {
        request: (async (request: { op: string; name?: string }) => {
          ops.push(request.op)
          if (request.op === 'create') census.push({ name: request.name!, serial: 1, dead: false, stopping: false })
          if (request.op === 'census') return census
          if (request.op === 'kill') {
            // The host deletes the session in its finally, whether or not its program exited.
            const at = census.findIndex((s) => s.name === request.name)
            if (at >= 0) census.splice(at, 1)
            if (stop !== 'succeeds') throw new Error(`Program in session ${request.name} did not exit within 7 seconds`)
          }
          return {}
        }) as unknown as HostApiClient['request']
      }
      const host = createHostTmuxApi(client, { platform: 'win32', env: { Path: 'C:\\Windows' } })
      // The startup check fails after creation: the pane reads as not live.
      const tmux = { ...host, isPaneLive: async () => false, capturePane: async () => '' } as TmuxApi
      const windows = new SessionManager(db, PresetRegistry.from([...manager.listPresets()]), tmux, {
        prepare: async () => {}
      } as unknown as ContextProvider)
      windows.platform = 'win32'
      windows.startupOverrides = { durationMs: 0 }
      windows.accountIdentity = () => 'default@example.com'
      windows.prepareClaudeProfile = async () => ({
        CLAUDE_SECURESTORAGE_CONFIG_DIR: 'C:\\p\\p1',
        CLAUDE_CONFIG_DIR: 'C:\\p\\p1\\config'
      })
      try {
        await expect(windows.spawn('profile-p1', tmpdir(), null)).rejects.toBeInstanceOf(StartupExitError)
        // Created, then stopped once, then looked up only after a stop that returned.
        expect(ops).toEqual(stop === 'succeeds' ? ['create', 'kill', 'census'] : ['create', 'kill'])
        expect(census).toEqual([])
        expect(windows.accountInUse('p1')).toEqual({ panes: 0, unconfirmed: outcome === 'held' ? 1 : 0 })
      } finally {
        db.close()
      }
    }
  )

  it('keeps the account in use while one of two overlapping starts is still running', async () => {
    const { db, manager, spawn, prepare } = fixture()
    try {
      let resume!: () => void
      prepare.mockImplementationOnce(async () => ({
        CLAUDE_SECURESTORAGE_CONFIG_DIR: '/f/p1',
        CLAUDE_CONFIG_DIR: '/f/p1/config'
      }))
      prepare.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resume = () => done({ CLAUDE_SECURESTORAGE_CONFIG_DIR: '/f/p1', CLAUDE_CONFIG_DIR: '/f/p1/config' })
          })
      )
      spawn.mockRejectedValueOnce(new Error('the first start failed'))
      const first = manager.spawn('profile-p1', tmpdir(), null)
      const second = manager.spawn('profile-p1', tmpdir(), null)
      expect(manager.accountInUse('p1').panes).toBe(2)
      await expect(first).rejects.toThrow('the first start failed')
      // The first has ended; the second still holds the account.
      expect(manager.accountInUse('p1').panes).toBe(1)
      resume()
      await second
      expect(manager.accountInUse('p1')).toEqual({ panes: 1, unconfirmed: 0 })
    } finally {
      db.close()
    }
  })

  it('looks transcripts up under the launch base, not under the home folder', () => {
    const { db, manager } = fixture()
    try {
      manager.claudeHome = '/home-folder'
      expect(manager.claudeConfigDir('p1')).toBe(join('/home-folder', '.vibechemy', 'profiles', 'p1', 'config'))
      manager.profileBase = '/launch-base'
      expect(manager.claudeConfigDir('p1')).toBe(join('/launch-base', 'profiles', 'p1', 'config'))
      expect(manager.claudeConfigDir(null)).toBe(join('/home-folder', '.claude'))
    } finally {
      db.close()
    }
  })

  it('hands the Windows session host both account paths with their backslashes intact', async () => {
    const { db, manager, spawn, prepare } = fixture()
    const account = {
      CLAUDE_SECURESTORAGE_CONFIG_DIR: 'C:\\Profiles\\op\\.vibechemy\\profiles\\p1',
      CLAUDE_CONFIG_DIR: 'C:\\Profiles\\op\\.vibechemy\\profiles\\p1\\config'
    }
    prepare.mockResolvedValue(account)
    try {
      await manager.spawn('profile-p1', tmpdir(), null)
      const [, cwd, command] = spawn.mock.calls[0]
      // Parse the command line through the same host backend used on Windows.
      const created: HostLaunch[] = []
      const client: HostApiClient = {
        request: (async (request: { op: string; launch?: HostLaunch }) => {
          if (request.op === 'create') created.push(request.launch!)
          return {}
        }) as unknown as HostApiClient['request']
      }
      await createHostTmuxApi(client, { platform: 'win32', env: { Path: 'C:\\Windows' } }).newDetachedSession(
        'mc_profile',
        cwd,
        command
      )
      expect(created).toHaveLength(1)
      expect(created[0].env).toMatchObject(account)
      expect(created[0].unsetEnv).toEqual(
        expect.arrayContaining(['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'])
      )
      expect(created[0].file).toBe('claude')
    } finally {
      db.close()
    }
  })
})
