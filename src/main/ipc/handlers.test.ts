import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { removeTestTree } from '../../testRemoveTree'
import { folderLink, hostMakesFileSymlinks } from '../../testLinks'
import { mkdirSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { ControlPlane } from '../control/ControlPlane'
import { SessionManager, type TmuxApi } from '../sessions/SessionManager'
import { PresetRegistry } from '../presets/PresetRegistry'
import { openDatabase } from '../db/database'
import type { ContextProvider } from '../context/ContextProvider'
import type { MergeService } from '../git/MergeService'
import type { ProjectStore } from '../projects/ProjectStore'
import type { SettingsStore } from '../settings/SettingsStore'
import { IPC } from '@shared/ipc'
import { profileKeychainService } from '../usage/adapters/claude'
import { PROFILES_KEY } from '@shared/agents/profiles'
import { LoginRosterCache } from '@shared/sessions/loginRoster'
import type { SessionRecord } from '@shared/types'
import * as backend from '../sessions/backend'
import { registerIpc, type IpcDeps } from './handlers'

const transport = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  events: new Map<string, (...args: unknown[]) => unknown>(),
  openExternal: vi.fn(async () => {}),
  openPath: vi.fn(async () => ''),
  openText: vi.fn(async () => {}),
  liveList: vi.fn(async () => [{ id: 'w1', tmuxName: 'fixture' }]),
  credsRead: vi.fn(async () => ({ state: 'signed-in', subscriptionType: null })),
  remove: vi.fn(),
  rmSync: vi.fn(),
  lstatSync: vi.fn(),
  unlinkSync: vi.fn(),
  actualUnlink: (() => {}) as (path: import('node:fs').PathLike) => void,
  actualLstat: (() => {}) as unknown as typeof import('node:fs').lstatSync,
  execFile: vi.fn(),
  kill: vi.fn(async () => {}),
  detach: vi.fn(async () => {}),
  discard: vi.fn(async () => ({ ok: true })),
  switchAccount: vi.fn(async () => ({ ok: true, sessionId: 'lead' })),
  messageBox: vi.fn(async () => ({ response: 0 }))
}))
const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  return mkdtempSync(`${tmpdir()}/mc-ipc-audit-`)
})
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()), homedir: () => home }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  transport.rmSync.mockImplementation(actual.rmSync)
  transport.unlinkSync.mockImplementation(actual.unlinkSync)
  transport.lstatSync.mockImplementation(actual.lstatSync)
  transport.actualUnlink = actual.unlinkSync
  transport.actualLstat = actual.lstatSync
  return {
    ...actual,
    rm: transport.remove,
    rmSync: transport.rmSync,
    unlinkSync: transport.unlinkSync,
    lstatSync: transport.lstatSync
  }
})
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: transport.execFile
}))
afterAll(() => removeTestTree(home))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => transport.handlers.set(channel, fn),
    on: (channel: string, fn: (...args: unknown[]) => unknown) => transport.events.set(channel, fn)
  },
  app: {},
  BrowserWindow: { fromWebContents: () => undefined },
  dialog: { showMessageBox: transport.messageBox },
  shell: { openExternal: transport.openExternal, openPath: transport.openPath },
  Menu: {},
  clipboard: {}
}))
vi.mock('../agents/ClaudeProfileStatus', () => ({
  createClaudeProfileStatusReader: () => ({ read: transport.credsRead })
}))

const mainFrame = { url: 'file:///app/index.html' }
const owner = { mainFrame }
const getSetting = vi.fn<(key: string) => string>(() => 'private-fixture-value')
const write = vi.fn()
const attach = vi.fn()
const resize = vi.fn()
const spawn = vi.fn(async () => ({ id: 'new' }))

let registeredDeps: IpcDeps
beforeEach(() => {
  removeTestTree(join(home, '.vibechemy'))
  transport.rmSync.mockClear()
  transport.unlinkSync.mockClear()
  transport.handlers.clear()
  transport.events.clear()
  getSetting.mockReset().mockReturnValue('private-fixture-value')
  write.mockClear()
  attach.mockClear()
  resize.mockClear()
  spawn.mockClear()
  transport.openExternal.mockClear()
  transport.openPath.mockClear()
  transport.openText.mockClear()
  transport.credsRead.mockClear()
  transport.remove.mockClear()
  transport.execFile.mockClear()
  transport.kill.mockClear()
  transport.liveList.mockReset().mockResolvedValue([{ id: 'w1', tmuxName: 'fixture' }])
  transport.detach.mockClear()
  transport.discard.mockClear()
  transport.switchAccount.mockReset().mockResolvedValue({ ok: true, sessionId: 'lead' })
  transport.messageBox.mockReset().mockResolvedValue({ response: 0 })
  registeredDeps = {
    claudeAccount: () => 'same@example.com',
    settings: { get: getSetting, set: () => {} },
    control: { installSettingsWriter: () => {}, switchAccount: transport.switchAccount },
    pty: { write, attach, resize, detach: transport.detach },
    sessions: {
      list: () => [{ id: 'w1', tmuxName: 'fixture', presetId: 'claude-opus', status: 'running' }],
      liveList: transport.liveList,
      spawn,
      kill: transport.kill,
      rowById: (id: string) => ({
        id,
        presetId: id === 'legacy-profile' ? 'profile-account-1' : id === 'lead' ? 'orchestrator' : 'claude-opus',
        accountProfileId: id === 'profile-pane' ? 'account-1' : null,
        status: 'running',
        cwd: home,
        projectId: 'p1'
      })
    },
    presets: {
      get: (id: string) => ({ id, isOrchestrator: id === 'orchestrator' }),
      validationIds: () => new Set(['worker'])
    },
    merge: { discard: transport.discard },
    projects: { getProject: (id: string) => (id === 'p1' ? { id, rootPath: '/approved-project' } : undefined) },
    notifySessions: () => {},
    notifyExit: () => {},
    notifyPresets: () => {},
    reloadProfiles: () => {},
    usage: { invalidate: () => {} },
    // These cases describe the macOS Keychain flow on any host; the Windows cases inject 'win32'.
    platform: 'darwin',
    profileBase: join(home, '.vibechemy')
  } as unknown as IpcDeps
  registerIpc(registeredDeps)
})

describe('usage settings invalidation', () => {
  it.each([
    ['usage.hidden.grok', 'on', true],
    ['usage.hidden.grok', 'off', true],
    ['usage.hidden.claude-account-1', 'on', true],
    ['usage.claudeKeychain', 'on', true],
    ['unrelated.setting', 'on', false]
  ] as const)('persists %s = %s and invalidates only usage settings', async (key, value, invalidates) => {
    const set = vi.spyOn(registeredDeps.settings, 'set')
    const invalidate = vi.spyOn(registeredDeps.usage, 'invalidate')
    await transport.handlers.get(IPC.settingsSet)!({ sender: owner, senderFrame: mainFrame }, { key, value })
    expect(set).toHaveBeenCalledWith(key, value)
    expect(invalidate).toHaveBeenCalledTimes(invalidates ? 1 : 0)
    if (invalidates) expect(set.mock.invocationCallOrder[0]).toBeLessThan(invalidate.mock.invocationCallOrder[0])
  })
})

describe('product IPC caller boundary', () => {
  it('switches the same pane through the shared control seam, never spawning a second pane', async () => {
    const result = await transport.handlers.get(IPC.profileSwitch)!(
      { sender: owner, senderFrame: mainFrame },
      { sessionId: 'lead', profileId: 'account-two' }
    )
    expect(result).toEqual({ ok: true, sessionId: 'lead' })
    expect(transport.switchAccount).toHaveBeenCalledWith('lead', 'account-two')
    expect(spawn).not.toHaveBeenCalled()
  })

  it('cancels a mid-turn switch without retrying the interruption', async () => {
    transport.switchAccount.mockResolvedValueOnce({
      ok: false,
      requiresConfirmation: true,
      message: 'Mid-turn'
    } as never)
    const result = await transport.handlers.get(IPC.profileSwitch)!(
      { sender: owner, senderFrame: mainFrame },
      { sessionId: 'lead', profileId: null }
    )
    expect(result).toMatchObject({ ok: false, message: 'Switch cancelled' })
    expect(transport.switchAccount).toHaveBeenCalledTimes(1)
  })

  it('proceeds with only the confirmed pane and target account', async () => {
    transport.switchAccount.mockResolvedValueOnce({
      ok: false,
      requiresConfirmation: true,
      message: 'Mid-turn'
    } as never)
    transport.messageBox.mockResolvedValueOnce({ response: 1 })
    await transport.handlers.get(IPC.profileSwitch)!(
      { sender: owner, senderFrame: mainFrame },
      { sessionId: 'lead', profileId: null }
    )
    expect(transport.switchAccount).toHaveBeenLastCalledWith('lead', null, true)
  })

  it('sign-in carries the profile through the shared session preparation seam', async () => {
    getSetting.mockReturnValueOnce(
      JSON.stringify([{ id: 'account-1', agentId: 'claude', label: 'Work', role: 'both' }])
    )
    const result = await transport.handlers.get(IPC.profileSignIn)!(
      { sender: owner, senderFrame: mainFrame },
      { id: 'account-1', projectId: 'p1' }
    )
    expect(result).toEqual({ ok: true, sessionId: 'new' })
    expect(spawn).toHaveBeenCalledWith('claude-opus', '/approved-project', 'p1', {
      argsOverride: [],
      claudeProfileId: 'account-1',
      openingPrompt: ''
    })
  })

  it('reads the recorded profile for login panes and never guesses for legacy profile panes', async () => {
    const dir = join(home, '.vibechemy/profiles/account-1/config')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'actual@example.com' } }))
    const event = { sender: owner, senderFrame: mainFrame }
    expect(await transport.handlers.get(IPC.accountClaude)!(event, 'profile-pane')).toMatchObject({
      email: 'actual@example.com'
    })
    expect(await transport.handlers.get(IPC.accountClaude)!(event, 'legacy-profile')).toMatchObject({ email: null })
    expect(await transport.handlers.get(IPC.accountClaude)!(event, undefined)).toEqual({ email: 'same@example.com' })
  })

  it('status exposes profile emails and flags both duplicate profiles and the default login', async () => {
    const roster = [
      { id: 'account-1', agentId: 'claude', label: 'Work', role: 'both' },
      { id: 'account-2', agentId: 'claude', label: 'Personal', role: 'both' }
    ]
    for (const p of roster) {
      const dir = join(home, '.vibechemy/profiles', p.id, 'config')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'same@example.com' } }))
    }
    getSetting.mockReturnValueOnce(JSON.stringify(roster)).mockReturnValueOnce('off')
    const result = await transport.handlers.get(IPC.profileStatus)!({ sender: owner, senderFrame: mainFrame })
    expect(result).toMatchObject([
      { id: 'account-1', email: 'same@example.com', sameAccountAs: ['Default Claude login', 'Personal'] },
      { id: 'account-2', email: 'same@example.com', sameAccountAs: ['Default Claude login', 'Work'] },
      { id: '@default', email: 'same@example.com', livePaneCount: 1 }
    ])
    expect(transport.credsRead).toHaveBeenCalledWith(expect.any(String), false)
  })

  it('does not recursively remove credentials through a replaced profiles parent', async () => {
    const base = join(home, '.vibechemy')
    const outside = join(home, 'outside')
    mkdirSync(base, { recursive: true })
    mkdirSync(join(outside, 'account-1'), { recursive: true })
    folderLink(outside, join(base, 'profiles'))
    getSetting.mockReturnValueOnce(
      JSON.stringify([{ id: 'account-1', agentId: 'claude', label: 'Account', role: 'both' }])
    )
    await transport.handlers.get(IPC.settingsSet)!(
      { sender: owner, senderFrame: mainFrame },
      { key: PROFILES_KEY, value: '[]' }
    )
    expect(transport.remove.mock.calls.length).toBe(0)
    expect(existsSync(join(outside, 'account-1'))).toBe(true)
    expect(transport.execFile).toHaveBeenCalledWith(
      'security',
      ['delete-generic-password', '-s', profileKeychainService(join(base, 'profiles/account-1'))],
      { windowsHide: true },
      expect.any(Function)
    )
  })

  // A link to a FILE: skipped, for that reason, where this host cannot make one (Windows at an app's own rights).
  it.skipIf(!hostMakesFileSymlinks())(
    'still purges a removed account without following its shared config links',
    async () => {
      const dir = join(home, '.vibechemy', 'profiles', 'account-1')
      mkdirSync(join(dir, 'config'), { recursive: true })
      const target = join(home, 'shared-keep')
      writeFileSync(target, 'shared bytes')
      symlinkSync(target, join(dir, 'config', 'settings.json'))
      getSetting.mockReturnValueOnce(
        JSON.stringify([{ id: 'account-1', agentId: 'claude', label: 'Account', role: 'both' }])
      )
      await transport.handlers.get(IPC.settingsSet)!(
        { sender: owner, senderFrame: mainFrame },
        { key: PROFILES_KEY, value: '[]' }
      )
      expect(existsSync(dir)).toBe(false)
      expect(readFileSync(target, 'utf8')).toBe('shared bytes')
      expect(transport.execFile.mock.calls.length).toBe(1)
    }
  )

  describe('Claude accounts (the Windows path, and the account list on every platform)', () => {
    const roster = [
      { id: 'account-1', agentId: 'claude', label: 'Work', role: 'both' },
      { id: 'account-2', agentId: 'claude', label: 'Personal', role: 'both' }
    ]
    const remaining = JSON.stringify([roster[1]])
    const accountDir = (id: string, base = join(home, '.vibechemy')): string => join(base, 'profiles', id)
    const event = { sender: owner, senderFrame: mainFrame }
    /** The exact text a Settings write was refused with. */
    const rejection = async (write: Promise<unknown>): Promise<string> =>
      write.then(
        () => 'resolved',
        (error: Error) => error.message
      )

    /** An account folder as the CLI leaves it: the sign-in stand-in (empty), private state and one junction. */
    function account(
      id: string,
      options: { base?: string; signedIn?: boolean; email?: string } = {}
    ): { dir: string; shared: string } {
      const dir = accountDir(id, options.base)
      mkdirSync(join(dir, 'config'), { recursive: true })
      if (options.signedIn ?? true) writeFileSync(join(dir, '.credentials.json'), '')
      writeFileSync(join(dir, 'config', 'history.jsonl'), 'private')
      writeFileSync(
        join(dir, 'config', '.claude.json'),
        JSON.stringify({ oauthAccount: { emailAddress: options.email ?? `${id}@x` } })
      )
      const shared = join(home, `shared-skills-${id}-${Math.random().toString(36).slice(2)}`)
      mkdirSync(shared, { recursive: true })
      writeFileSync(join(shared, 'keep'), 'shared bytes')
      symlinkSync(shared, join(dir, 'config', 'skills'), 'junction')
      return { dir, shared }
    }

    /** A real settings store, the real IPC writer and the real configure_agents action, wired as in the app. */
    function wired(
      options: {
        platform?: NodeJS.Platform
        base?: string
        rows?: SessionRecord[]
        unconfirmed?: number
        sessions?: SessionManager
      } = {}
    ): {
      values: Map<string, string>
      viaSettings: (value: string) => Promise<unknown>
      viaAgent: (ref: string) => ReturnType<ControlPlane['configureAgents']>
    } {
      const values = new Map([[PROFILES_KEY, JSON.stringify(roster)]])
      const store = { get: (k: string) => values.get(k) ?? null, set: (k: string, v: string) => void values.set(k, v) }
      // The handler asks only accountInUse; the stand-in answers from the given rows as SessionManager would.
      const rows = options.rows ?? []
      const sessions = options.sessions ?? {
        ...registeredDeps.sessions,
        list: () => rows,
        accountInUse: (id: string) => ({
          panes: rows.filter((r) => r.accountProfileId === id).length,
          unconfirmed: id === 'account-1' ? (options.unconfirmed ?? 0) : 0
        })
      }
      const cp = new ControlPlane(
        sessions as unknown as SessionManager, {} as MergeService, {} as ProjectStore,
        () => {}, () => {}, undefined, undefined, undefined, undefined, store as unknown as SettingsStore
      )
      cp.platform = options.platform ?? 'win32'
      registerIpc({
        ...registeredDeps,
        platform: options.platform ?? 'win32',
        profileBase: options.base ?? join(home, '.vibechemy'),
        settings: store as unknown as IpcDeps['settings'],
        sessions: sessions as unknown as IpcDeps['sessions'],
        control: cp
      })
      return {
        values,
        viaSettings: async (value) =>
          transport.handlers.get(IPC.settingsSet)!(event, { key: PROFILES_KEY, value }) as Promise<unknown>,
        viaAgent: (ref) => cp.configureAgents({ action: 'remove_account', ref })
      }
    }

    it('reads each sign-in from its file, never from the Keychain, and shows no plan tier', async () => {
      account('account-1')
      mkdirSync(join(accountDir('account-2'), 'config'), { recursive: true })
      // The tier opt-in is on: on the Mac this would read the plan from the Keychain.
      getSetting.mockImplementation((key) => (key === PROFILES_KEY ? JSON.stringify(roster) : 'on'))
      registerIpc({ ...registeredDeps, platform: 'win32' })
      const result = await transport.handlers.get(IPC.profileStatus)!(event)
      expect(result).toMatchObject([
        { id: 'account-1', state: 'signed-in', subscriptionType: null, email: 'account-1@x' },
        { id: 'account-2', state: 'signed-out', subscriptionType: null, email: null },
        { id: '@default' }
      ])
      expect(transport.credsRead).not.toHaveBeenCalled()
      expect(transport.execFile).not.toHaveBeenCalled()
    })

    // The macOS purge removes folders recursively; on a Windows host its fixture would hold a real junction.
    it.each(process.platform === 'win32' ? (['win32'] as const) : (['win32', 'darwin'] as const))(
      'status, the pane badge and removal act on the launch base, not on the home folder (%s)',
      async (platform) => {
        const launchBase = join(home, 'launch-base')
        account('account-1', { base: launchBase, email: 'launch@x' })
        // The same id under the home folder: signed out, another email. Nothing may read or remove it.
        const elsewhere = account('account-1', { signedIn: false, email: 'elsewhere@x' })
        getSetting.mockImplementation((key) => (key === PROFILES_KEY ? JSON.stringify(roster) : 'off'))
        registerIpc({ ...registeredDeps, claudeIdentity: undefined, platform, profileBase: launchBase })
        const status = (await transport.handlers.get(IPC.profileStatus)!(event)) as { id: string }[]
        expect(status.find((row) => row.id === 'account-1')).toMatchObject({
          state: 'signed-in',
          email: 'launch@x'
        })
        if (platform === 'darwin')
          expect(transport.credsRead).toHaveBeenCalledWith(
            profileKeychainService(join(launchBase, 'profiles', 'account-1')),
            false
          )
        expect(await transport.handlers.get(IPC.accountClaude)!(event, 'profile-pane')).toMatchObject({
          email: 'launch@x'
        })
        const w = wired({ platform, base: launchBase })
        await w.viaSettings(remaining)
        expect(existsSync(accountDir('account-1', launchBase))).toBe(false)
        expect(readFileSync(join(elsewhere.dir, 'config', 'history.jsonl'), 'utf8')).toBe('private')
        if (platform === 'darwin')
          expect(transport.execFile).toHaveBeenCalledWith(
            'security',
            ['delete-generic-password', '-s', profileKeychainService(join(launchBase, 'profiles', 'account-1'))],
            { windowsHide: true },
            expect.any(Function)
          )
      }
    )

    it.each(['settings', 'agent'] as const)(
      'removing an account through the %s path deletes its folder and sign-in file and follows no link',
      async (via) => {
        const { dir, shared } = account('account-1')
        const w = wired()
        transport.rmSync.mockClear()
        if (via === 'settings') expect(await w.viaSettings(remaining)).toBeUndefined()
        else
          expect(await w.viaAgent('account-1')).toMatchObject({
            ok: true,
            summary: 'removed account "Work" (its chips are gone; its saved login, if it had one, was deleted)'
          })
        expect(w.values.get(PROFILES_KEY)).toBe(remaining)
        expect(existsSync(dir)).toBe(false)
        expect(readFileSync(join(shared, 'keep'), 'utf8')).toBe('shared bytes')
        // The Windows purge reached the seam with its platform: no recursive remove, no Keychain call.
        expect(transport.rmSync).not.toHaveBeenCalled()
        expect(transport.execFile).not.toHaveBeenCalled()
        expect(transport.remove).not.toHaveBeenCalled()
      }
    )

    it('refuses a write that removes two accounts, deleting nothing', async () => {
      const first = account('account-1')
      const second = account('account-2')
      const w = wired()
      expect(await rejection(w.viaSettings('[]'))).toBe('Remove one account at a time. Nothing was changed.')
      expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
      for (const { dir } of [first, second]) {
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
        expect(readFileSync(join(dir, 'config', 'history.jsonl'), 'utf8')).toBe('private')
      }
    })

    it.each(['settings', 'agent'] as const)(
      'refuses through the %s path, changing nothing, while the account has panes',
      async (via) => {
        const { dir } = account('account-1')
        const pane = { id: 'w', presetId: 'claude-opus', accountProfileId: 'account-1', isClaude: true }
        const rows = [
          { ...pane, status: 'running' },
          { ...pane, id: 'w2', status: 'detached' }
        ] as SessionRecord[]
        const w = wired({ rows })
        const sentence =
          'Cannot remove the account "Work" (account-1) yet: it has 2 panes running or starting. Close them first. ' +
          'Nothing was changed.'
        if (via === 'settings') expect(await rejection(w.viaSettings(remaining))).toBe(sentence)
        else
          expect(await w.viaAgent('account-1')).toEqual({
            ok: false,
            code: 'account_removal_refused',
            message: sentence
          })
        expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
        expect(existsSync(join(dir, 'config', 'history.jsonl'))).toBe(true)
      }
    )

    it('refuses while a spawn on the account is still starting, and removes it once the spawn has ended', async () => {
      const { dir } = account('account-1')
      const db = openDatabase(':memory:')
      try {
        const manager = new SessionManager(
          db,
          PresetRegistry.from([
            {
              id: 'profile-account-1',
              name: 'Work',
              command: 'claude',
              args: [],
              env: {},
              claudeProfileId: 'account-1'
            }
          ]),
          {} as TmuxApi,
          { prepare: async () => {} } as unknown as ContextProvider
        )
        // The spawn has selected the account and waits in its preparation: no session row exists yet.
        let stop!: () => void
        manager.prepareClaudeProfile = () =>
          new Promise((_, reject) => {
            stop = () => reject(new Error('stopped by the test'))
          })
        const spawning = manager.spawn('profile-account-1', home, null).catch((error: Error) => error)
        const w = wired({ sessions: manager })
        expect(await rejection(w.viaSettings(remaining))).toBe(
          'Cannot remove the account "Work" (account-1) yet: it has 1 pane running or starting. Close it first. ' +
            'Nothing was changed.'
        )
        expect(await w.viaAgent('account-1')).toMatchObject({ ok: false, code: 'account_removal_refused' })
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
        stop()
        expect(await spawning).toBeInstanceOf(Error)
        expect(await w.viaAgent('account-1')).toMatchObject({ ok: true })
        expect(existsSync(dir)).toBe(false)
      } finally {
        db.close()
      }
    })

    it.each(['settings', 'agent'] as const)(
      'a purge refused by its own check through the %s path says what is wrong, without a path',
      async (via) => {
        // The profiles folder is a junction to a folder outside the Vibechemy folder.
        const outside = join(home, 'outside-profiles')
        mkdirSync(join(outside, 'account-1'), { recursive: true })
        writeFileSync(join(outside, 'account-1', '.credentials.json'), '')
        mkdirSync(join(home, '.vibechemy'), { recursive: true })
        symlinkSync(outside, join(home, '.vibechemy', 'profiles'), 'junction')
        const w = wired()
        const sentence =
          'Could not remove the account "Work" (account-1): the profiles folder is a symlink or junction where a real ' +
          'folder must be (LINKED). Nothing was saved and the account stays on the list: fix that, then remove it again.'
        if (via === 'settings') expect(await rejection(w.viaSettings(remaining))).toBe(sentence)
        else
          expect(await w.viaAgent('account-1')).toEqual({
            ok: false,
            code: 'account_removal_refused',
            message: sentence
          })
        expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
        expect(existsSync(join(outside, 'account-1', '.credentials.json'))).toBe(true)
      }
    )

    it.each(['settings', 'agent'] as const)(
      'a failed purge through the %s path saves nothing, says where and why, and removing again finishes',
      async (via) => {
        const { dir, shared } = account('account-1')
        const busy = join('config', 'history.jsonl')
        transport.unlinkSync.mockImplementation((path) => {
          if (String(path).endsWith(busy)) throw Object.assign(new Error(`EBUSY: unlink '${path}'`), { code: 'EBUSY' })
          return transport.actualUnlink(path)
        })
        const w = wired()
        const sentence =
          `Could not remove the account "Work" (account-1): deleting ${busy} failed (EBUSY). Nothing was saved and ` +
          'the account stays on the list: close whatever uses it, then remove it again.'
        try {
          if (via === 'settings') expect(await rejection(w.viaSettings(remaining))).toBe(sentence)
          else
            expect(await w.viaAgent('account-1')).toEqual({
              ok: false,
              code: 'account_removal_refused',
              message: sentence
            })
        } finally {
          transport.unlinkSync.mockImplementation(transport.actualUnlink)
        }
        expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
        // The sign-in file went first; the rest waits for the retry.
        expect(existsSync(join(dir, '.credentials.json'))).toBe(false)
        expect(existsSync(join(dir, busy))).toBe(true)
        if (via === 'settings') expect(await w.viaSettings(remaining)).toBeUndefined()
        else expect(await w.viaAgent('account-1')).toMatchObject({ ok: true })
        expect(w.values.get(PROFILES_KEY)).toBe(remaining)
        expect(existsSync(dir)).toBe(false)
        expect(readFileSync(join(shared, 'keep'), 'utf8')).toBe('shared bytes')
      }
    )

    it('runs the purge of the platform it is given (macOS here, on any host: no link in this fixture)', async () => {
      const dir = accountDir('account-1')
      mkdirSync(join(dir, 'config'), { recursive: true })
      writeFileSync(join(dir, 'config', 'history.jsonl'), 'private')
      const w = wired({ platform: 'darwin' })
      transport.rmSync.mockClear()
      await w.viaSettings(remaining)
      // The macOS branch removes a top-level folder recursively; a dropped platform on a Windows host would walk it.
      expect(transport.rmSync).toHaveBeenCalled()
      expect(existsSync(dir)).toBe(false)
    })

    /** An account folder with no link in it, so the macOS purge may run on any host. */
    function plainAccount(id: string): string {
      const dir = accountDir(id)
      mkdirSync(join(dir, 'config'), { recursive: true })
      writeFileSync(join(dir, '.credentials.json'), '')
      writeFileSync(join(dir, 'config', 'history.jsonl'), 'private')
      return dir
    }
    const blanked = JSON.stringify([{ ...roster[0], label: '' }, roster[1]])

    // Malformed roster inputs must preserve every account on each platform.
    it.each([
      ['darwin', 'a blanked name', blanked],
      ['darwin', 'a value that is an object', JSON.stringify({ id: 'account-1' })],
      ['darwin', 'broken JSON', '[{"id":"account-1"'],
      ['win32', 'a blanked name', blanked],
      ['win32', 'a value that is an object', JSON.stringify({ id: 'account-1' })],
      ['win32', 'broken JSON', '[{"id":"account-1"']
    ] as const)('%s: %s purges nothing through the Settings write', async (platform, input, next) => {
      const dirs = [plainAccount('account-1'), plainAccount('account-2')]
      const w = wired({ platform })
      transport.rmSync.mockClear()
      const outcome = await rejection(w.viaSettings(next))
      if (input === 'a blanked name') {
        // A well-formed list: saved as written, and the row keeps its account.
        expect(outcome).toBe('resolved')
        expect(w.values.get(PROFILES_KEY)).toBe(next)
      } else {
        expect(outcome).toBe('The account list is not valid. Nothing was changed.')
        expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
      }
      for (const dir of dirs) expect(readFileSync(join(dir, 'config', 'history.jsonl'), 'utf8')).toBe('private')
      for (const dir of dirs) expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
      expect(transport.rmSync).not.toHaveBeenCalled()
      expect(transport.execFile).not.toHaveBeenCalled()
    })

    it.each([
      ['darwin', 'named'],
      ['darwin', 'saved with a blank name'],
      ['win32', 'named'],
      ['win32', 'saved with a blank name']
    ] as const)(
      '%s: a real removal still purges exactly that one account (its row %s before)',
      async (platform, before) => {
        const [gone, kept] = [plainAccount('account-1'), plainAccount('account-2')]
        const w = wired({ platform })
        if (before !== 'named') w.values.set(PROFILES_KEY, blanked)
        expect(await rejection(w.viaSettings(remaining))).toBe('resolved')
        expect(w.values.get(PROFILES_KEY)).toBe(remaining)
        expect(existsSync(gone)).toBe(false)
        expect(readFileSync(join(kept, 'config', 'history.jsonl'), 'utf8')).toBe('private')
        if (platform === 'darwin')
          expect(transport.execFile).toHaveBeenCalledExactlyOnceWith(
            'security',
            [
              'delete-generic-password',
              '-s',
              profileKeychainService(join(home, '.vibechemy', 'profiles', 'account-1'))
            ],
            { windowsHide: true },
            expect.any(Function)
          )
        else expect(transport.execFile).not.toHaveBeenCalled()
      }
    )

    it('keeps an account whose row is still in the list under another or a blank label, and removes it later', async () => {
      const w = wired()
      for (const label of ['', '   ', 'Renamed']) {
        const { dir } = account('account-1')
        w.values.set(PROFILES_KEY, JSON.stringify(roster))
        const next = JSON.stringify([{ ...roster[0], label }, roster[1]])
        expect(await w.viaSettings(next)).toBeUndefined()
        expect(w.values.get(PROFILES_KEY)).toBe(next)
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
        // Then the row is really dropped, from the list as it was saved: the account goes.
        expect(await w.viaSettings(remaining)).toBeUndefined()
        expect(w.values.get(PROFILES_KEY)).toBe(remaining)
        expect(existsSync(dir)).toBe(false)
      }
    })

    it('win32: a row saved with a blank name is still checked for running panes when it is dropped', async () => {
      const { dir } = account('account-1')
      const rows = [
        { id: 'w', presetId: 'claude-opus', accountProfileId: 'account-1', isClaude: true, status: 'running' }
      ] as SessionRecord[]
      const w = wired({ rows })
      w.values.set(PROFILES_KEY, blanked)
      expect(await rejection(w.viaSettings(remaining))).toBe(
        'Cannot remove the account "account-1" yet: it has 1 pane running or starting. Close it first. ' +
          'Nothing was changed.'
      )
      expect(w.values.get(PROFILES_KEY)).toBe(blanked)
      expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
    })

    it.each(['{', '{"id":"account-1"}', '[1]', '[null]', '[["account-1"]]', '[{"label":"no id"}]', '[{"id":7}]'])(
      'refuses a list that is not a well-formed list of rows (%s), changing nothing',
      async (next) => {
        const { dir } = account('account-1')
        const w = wired()
        expect(await rejection(w.viaSettings(next))).toBe('The account list is not valid. Nothing was changed.')
        expect(w.values.get(PROFILES_KEY)).toBe(JSON.stringify(roster))
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
      }
    )

    it.each(['settings', 'agent'] as const)(
      'refuses through the %s path while a failed start on the account may still run',
      async (via) => {
        const { dir } = account('account-1')
        const w = wired({ unconfirmed: 1 })
        const sentence =
          'Cannot remove the account "Work" (account-1) yet: a pane on this account may still be running; restart ' +
          'Vibechemy, then remove it. Nothing was changed.'
        if (via === 'settings') expect(await rejection(w.viaSettings(remaining))).toBe(sentence)
        else
          expect(await w.viaAgent('account-1')).toEqual({
            ok: false,
            code: 'account_removal_refused',
            message: sentence
          })
        expect(existsSync(join(dir, '.credentials.json'))).toBe(true)
      }
    )

    it('names the entry and the reason when a folder inside the account is on another volume', async () => {
      const { dir } = account('account-1')
      mkdirSync(join(dir, 'config', 'sessions'))
      writeFileSync(join(dir, 'config', 'sessions', '100.json'), 'private')
      transport.lstatSync.mockImplementation(((path: string, options?: { bigint?: boolean }) => {
        const s = transport.actualLstat(path, options as never)
        if (!String(path).endsWith(join('config', 'sessions')) || !options?.bigint) return s
        return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { dev: (s.dev as unknown as bigint) + 1n })
      }) as never)
      const w = wired()
      try {
        expect(await rejection(w.viaSettings(remaining))).toBe(
          `Could not remove the account "Work" (account-1): ${join('config', 'sessions')}: the folder is on another ` +
            'volume (OTHER_VOLUME). Nothing was saved and the account stays on the list: fix that, then remove it again.'
        )
      } finally {
        transport.lstatSync.mockImplementation(transport.actualLstat)
      }
      expect(readFileSync(join(dir, 'config', 'sessions', '100.json'), 'utf8')).toBe('private')
    })

    it('removes a reserved-name row without touching the disk and says nothing was there', async () => {
      const reserved = [{ id: 'con', agentId: 'claude', label: 'Old', role: 'both' }]
      const w = wired()
      w.values.set(PROFILES_KEY, JSON.stringify(reserved))
      transport.unlinkSync.mockClear()
      transport.rmSync.mockClear()
      expect(await w.viaAgent('con')).toMatchObject({
        ok: true,
        summary: 'removed account "Old" (its chips are gone; its folder was not looked at)'
      })
      expect(w.values.get(PROFILES_KEY)).toBe('[]')
      expect(transport.unlinkSync).not.toHaveBeenCalled()
      expect(transport.rmSync).not.toHaveBeenCalled()
    })
  })

})
it('badge and Accounts reads do not depend on the tmux census', async () => {
  transport.liveList.mockRejectedValue(new Error('census failed'))
  const event = { sender: owner, senderFrame: mainFrame }
  await expect(transport.handlers.get(IPC.accountClaude)!(event, 'lead')).resolves.toMatchObject({
    email: 'same@example.com'
  })
  await expect(transport.handlers.get(IPC.profileStatus)!(event)).resolves.toBeDefined()
  expect(transport.liveList).not.toHaveBeenCalled()
})

it.each([true, false])(
  'keeps legacy profiles unknown and matches only verified current identities (verifying=%s)',
  async (verifying) => {
    getSetting.mockImplementation((key) =>
      key === PROFILES_KEY ? JSON.stringify([{ id: 'account-1', label: 'Work', agentId: 'claude', role: 'both' }]) : ''
    )
    registerIpc({
      ...registeredDeps,
      claudeIdentity: (id) => ({
        email: id ? 'same@example.com' : verifying ? null : 'current@example.com',
        verifying: !id && verifying
      })
    })
    const event = { sender: owner, senderFrame: mainFrame }
    expect(await transport.handlers.get(IPC.accountClaude)!(event, 'legacy-profile')).toMatchObject({
      email: null,
      verifying: false
    })
    const profiles = (await transport.handlers.get(IPC.profileStatus)!(event)) as {
      id: string
      sameAccountAs: string[]
    }[]
    expect(profiles.find((p) => p.id === 'account-1')?.sameAccountAs).toEqual([])
  }
)

it('exposes persisted refresh failures to the affected pane and Settings', async () => {
  const failed = {
    id: 'new',
    presetId: 'claude-opus',
    accountVerifiedAfter: 42,
    accountIdentityUnverified: true,
    status: 'running'
  } as SessionRecord
  const identity = vi.fn((_id, _after, unverified) => ({ email: null, verifying: false, unverified }))
  registerIpc({
    ...registeredDeps,
    claudeLoginRoster: new LoginRosterCache(() => [failed]),
    claudeIdentity: identity,
    sessions: { ...registeredDeps.sessions, rowById: () => failed } as unknown as IpcDeps['sessions']
  })
  const event = { sender: owner, senderFrame: mainFrame }
  expect(await transport.handlers.get(IPC.accountClaude)!(event, 'lead')).toMatchObject({
    email: null,
    verifying: false,
    unverified: true
  })
  expect(identity).toHaveBeenCalledWith(null, 42, true)
  const statuses = await transport.handlers.get(IPC.profileStatus)!(event)
  expect(statuses).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: '@default', email: null, verifying: false, unverified: true })
    ])
  )
})

it('scopes verification to the individual pane launch, not the newest sibling launch', async () => {
  const identity = vi.fn(() => ({ email: 'known@example.com', verifying: false, refreshPending: true }))
  registerIpc({
    ...registeredDeps,
    claudeLoginRoster: new LoginRosterCache(
      () => [{ id: 'sibling', presetId: 'claude-opus', accountVerifiedAfter: 200 }] as SessionRecord[]
    ),
    claudeIdentity: identity,
    sessions: {
      ...registeredDeps.sessions,
      rowById: () => ({
        id: 'old',
        presetId: 'claude-opus',
        accountProfileId: null,
        accountVerifiedAfter: 100,
        accountIdentityUnverified: false
      })
    } as unknown as IpcDeps['sessions']
  })
  await transport.handlers.get(IPC.accountClaude)!({ sender: owner, senderFrame: mainFrame }, 'old')
  expect(identity).toHaveBeenCalledWith(null, 100, false)
})

// The New project button and register_project share a folder check. These cases pin the button’s
// accepted and rejected inputs.
describe('New project button (IPC projectCreate)', () => {
  function button(): {
    created: [string, string][]
    notifyProjects: ReturnType<typeof vi.fn>
    create: (name: string, rootPath: string) => unknown
  } {
    const created: [string, string][] = []
    const notifyProjects = vi.fn()
    registerIpc({
      ...registeredDeps,
      projects: {
        ...registeredDeps.projects,
        createProject: (name: string, rootPath: string) => {
          created.push([name, rootPath])
          return { id: `p${created.length}`, name, rootPath }
        }
      } as unknown as IpcDeps['projects'],
      notifyProjects
    })
    const create = (name: string, rootPath: string): unknown =>
      transport.handlers.get(IPC.projectCreate)!({ sender: owner, senderFrame: mainFrame }, { name, rootPath })
    return { created, notifyProjects, create }
  }

  it('trims the name and path, expands ~, creates the project and tells the window once', () => {
    mkdirSync(join(home, 'work', 'repo'), { recursive: true })
    const { created, notifyProjects, create } = button()
    expect(create('  Repo ', '  ~/work/repo ')).toEqual({
      id: 'p1',
      name: 'Repo',
      rootPath: join(home, 'work', 'repo')
    })
    expect(created).toEqual([['Repo', join(home, 'work', 'repo')]])
    expect(notifyProjects).toHaveBeenCalledTimes(1)
  })

  it('registers the same folder a second time (the button does not refuse a duplicate)', () => {
    mkdirSync(join(home, 'work', 'repo'), { recursive: true })
    const { created, notifyProjects, create } = button()
    create('Repo', join(home, 'work', 'repo'))
    create('Repo again', join(home, 'work', 'repo'))
    expect(created).toHaveLength(2)
    expect(notifyProjects).toHaveBeenCalledTimes(2)
  })

  it('accepts an empty name and a relative path to an existing folder (as given on POSIX, resolved on Windows)', () => {
    const { created, create } = button()
    create('   ', 'src')
    // Windows stores the platform's normal form for every folder; POSIX keeps the button as it was.
    expect(created).toEqual([['', process.platform === 'win32' ? win32.resolve('src') : 'src']])
  })

  it('refuses a missing folder and a file with its usual messages, creating nothing', () => {
    mkdirSync(join(home, 'work'), { recursive: true })
    writeFileSync(join(home, 'work', 'notes.txt'), 'x')
    const { created, notifyProjects, create } = button()
    expect(() => create('Gone', '~/work/gone')).toThrow(new Error(`Folder not found: ${join(home, 'work', 'gone')}`))
    expect(() => create('Notes', join(home, 'work', 'notes.txt'))).toThrow(
      new Error(`Not a folder: ${join(home, 'work', 'notes.txt')}`)
    )
    expect(created).toEqual([])
    expect(notifyProjects).not.toHaveBeenCalled()
  })
})

describe('session IPC reads and delivery', () => {
  const event = { sender: owner, senderFrame: mainFrame }

  it('uses the live census for both lists and applies the workspace filter', async () => {
    const live = [
      { id: 'live', projectId: 'p1' },
      { id: 'global', projectId: null }
    ] as SessionRecord[]
    vi.spyOn(registeredDeps.sessions, 'liveList').mockResolvedValue(live)
    expect(await transport.handlers.get(IPC.sessionListAll)!(event)).toEqual(live)
    expect(await transport.handlers.get(IPC.sessionList)!(event, 'p1')).toEqual([live[0]])
  })

  it.each(['staged', 'not-staged', 'blocked-dialog', 'send-failed', 'pane-gone'] as const)(
    'returns %s delivery failures to the submit and personal-agent callers',
    async (delivery) => {
      const sendToWorker = vi.fn().mockResolvedValue({ ok: false, delivery, message: delivery })
      Object.assign(registeredDeps.control, { sendToWorker })
      vi.spyOn(registeredDeps.sessions, 'list').mockReturnValue([
        { id: 'lead', presetId: 'personal-agent', projectId: 'p1', tmuxName: 'fixture' } as SessionRecord
      ])
      const check = vi.spyOn(backend, 'hasSession').mockResolvedValue(true)
      try {
        expect(
          await transport.handlers.get(IPC.paneType)!(event, { id: 'lead', text: 'hello', submit: true })
        ).toMatchObject({ ok: false, message: delivery })
        expect(await transport.handlers.get(IPC.handoffToPersonalAgent)!(event, 'p1')).toMatchObject({
          ok: false,
          message: delivery,
          sessionId: 'lead',
          summoned: false
        })
        expect(sendToWorker).toHaveBeenCalledTimes(2)
      } finally {
        check.mockRestore()
      }
    }
  )
})
