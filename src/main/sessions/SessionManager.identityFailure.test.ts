import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'
import { refreshClaudeIdentity } from '../presets/claudeProfileConfig'
import { ClaudeIdentityService } from './ClaudeIdentityService'
import { addWorktree } from './worktree'

const fault = vi.hoisted(() => ({ custodyFile: '' }))
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    writeFileSync: ((file, ...args) => {
      fs.writeFileSync(file, ...args)
      if (fault.custodyFile && String(file).startsWith(fault.custodyFile + '.vc-')) {
        const lock = fault.custodyFile + '.lock'
        fs.renameSync(lock, lock + '.original')
        fs.mkdirSync(lock)
        fault.custodyFile = ''
      }
    }) as typeof fs.writeFileSync
  }
})
vi.mock('./worktree', () => ({
  isGitRepo: async () => true,
  currentRef: async () => 'main',
  addWorktree: vi.fn(async (_root: string, path: string) => {
    mkdirSync(path, { recursive: true })
  }),
  provisionNodeModules: async () => {}
}))
const roots: string[] = []
const databases: ReturnType<typeof openDatabase>[] = []
afterEach(() => {
  fault.custodyFile = ''
  databases.splice(0).forEach((db) => db.close())
  roots.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true }))
  vi.restoreAllMocks()
})
function fixture(): {
  manager: SessionManager
  tmux: {
    newDetachedSession: Mock<() => Promise<void>>
    isPaneLive: Mock<() => Promise<boolean>>
    capturePane: Mock<() => Promise<string>>
    killSession: Mock<() => Promise<void>>
    releaseStartupOutput: Mock<() => Promise<void>>
    paneIdentity: () => Promise<{ paneId: string; pid: number }>
    paneStartCommand: () => Promise<string>
    respawnPane: Mock<() => Promise<void>>
  }
  db: ReturnType<typeof openDatabase>
  file: string
  root: string
  raw: string
} {
  const root = mkdtempSync(join(tmpdir(), 'mc-refresh-failure-'))
  roots.push(root)
  const file = join(root, '.claude.json')
  const raw = JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.com', profileFetchedAt: 1 } })
  writeFileSync(file, raw)
  const db = openDatabase(':memory:')
  databases.push(db)
  const worker = { id: 'claude-opus', name: 'Claude', command: 'claude', args: ['--model', 'sonnet'], env: {} }
  const presets = PresetRegistry.from([
    worker,
    { ...worker, id: 'profile-p1', claudeProfileId: 'p1' },
    { ...worker, id: 'profile-p2', claudeProfileId: 'p2' }
  ])
  const tmux = {
    newDetachedSession: vi.fn(async () => {}),
    isPaneLive: vi.fn(async () => true),
    capturePane: vi.fn(async () => ''),
    killSession: vi.fn(async () => {}),
    releaseStartupOutput: vi.fn(async () => {}),
    paneIdentity: async () => ({ paneId: '%1', pid: 123 }),
    paneStartCommand: async () => JSON.stringify('claude --model sonnet'),
    respawnPane: vi.fn(async () => {})
  }
  const manager = new SessionManager(
    db,
    presets,
    tmux as unknown as TmuxApi,
    { prepare: async () => {} } as unknown as ContextProvider,
    undefined,
    join(root, 'worktrees')
  )
  manager.prepareClaudeProfile = async () => ({})
  manager.startupOverrides = { durationMs: 0 }
  manager.discoverClaudeConversation = async () => ({
    sessionId: 'ab222222-2222-4222-8222-222222222222',
    state: 'idle'
  })
  manager.hasClaudeTranscript = async () => false
  return { manager, tmux, db, file, root, raw }
}
const faults = ['lock held', 'malformed config', 'custody loss'] as const
function breakRefresh(file: string, kind: (typeof faults)[number]): void {
  if (kind === 'lock held') mkdirSync(file + '.lock')
  else if (kind === 'malformed config') writeFileSync(file, '{broken')
  else fault.custodyFile = file
}
describe('cosmetic refresh failures never defeat launches or rollback', () => {
  it.each(faults)('spawns an isolated default and profile worker despite %s', async (kind) => {
    for (const preset of ['claude-opus', 'profile-p1']) {
      const f = fixture()
      breakRefresh(f.file, kind)
      f.manager.refreshClaudeIdentity = () => refreshClaudeIdentity(f.file, { lockTimeoutMs: 30 })
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      vi.mocked(addWorktree).mockClear()
      const row = await f.manager.spawn(preset, f.root, null, { isolate: true })
      expect(f.tmux.newDetachedSession).toHaveBeenCalledOnce()
      expect(addWorktree).toHaveBeenCalledOnce()
      expect(existsSync(row.cwd)).toBe(true)
      expect(vi.mocked(addWorktree).mock.calls[0][1]).toBe(row.cwd)
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 })
      expect(f.manager.rowById(row.id)).toMatchObject({
        status: 'running',
        accountIdentityUnverified: true,
        branch: expect.any(String)
      })
      expect(warn).toHaveBeenCalled()
      const identities = new ClaudeIdentityService(() => f.file)
      expect(identities.current(row.accountProfileId ?? null, row.accountVerifiedAfter!, true)).toMatchObject({
        email: kind === 'malformed config' ? null : 'stale@example.com',
        verifying: false,
        unverified: true
      })
      if (kind !== 'malformed config') expect(readFileSync(f.file, 'utf8')).toBe(f.raw)
      warn.mockRestore()
    }
  })
  it.each(faults)('switches despite %s and records an unverified target', async (kind) => {
    const f = fixture()
    const row = await f.manager.spawn('profile-p1', f.root, null)
    breakRefresh(f.file, kind)
    f.manager.refreshClaudeIdentity = () => refreshClaudeIdentity(f.file, { lockTimeoutMs: 30 })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await f.manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
    expect(f.tmux.respawnPane).toHaveBeenCalledOnce()
    expect(f.manager.rowById(row.id)).toMatchObject({
      status: 'running',
      accountProfileId: 'p2',
      accountIdentityUnverified: true
    })
  })
  it.each(faults)('rolls back a failed target even when source refresh encounters %s', async (kind) => {
    const f = fixture()
    const row = await f.manager.spawn('profile-p1', f.root, null)
    f.manager.refreshClaudeIdentity = async (id) =>
      id === 'p1' ? refreshClaudeIdentity(f.file, { lockTimeoutMs: 30 }) : 0
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.tmux.respawnPane
      .mockImplementationOnce(async () => {
        breakRefresh(f.file, kind)
        f.tmux.isPaneLive.mockResolvedValue(false)
        f.tmux.capturePane.mockResolvedValue('target failed')
      })
      .mockImplementationOnce(async () => {
        f.tmux.isPaneLive.mockResolvedValue(true)
      })
    expect(await f.manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
    expect(f.tmux.respawnPane).toHaveBeenCalledTimes(2)
    expect(f.tmux.killSession).not.toHaveBeenCalled()
    expect(f.manager.rowById(row.id)).toMatchObject({
      status: 'running',
      accountProfileId: 'p1',
      accountIdentityUnverified: true
    })
  })
})

it.each(['symlink', 'hardlink'])('a linked Default config (%s) cannot fail an ordinary pane launch', async (kind) => {
  const { symlinkSync, linkSync, renameSync } = await import('node:fs')
  const f = fixture()
  const target = f.file + '.linked-target'
  renameSync(f.file, target)
  if (kind === 'symlink') symlinkSync(target, f.file)
  else linkSync(target, f.file)
  f.manager.refreshClaudeIdentity = () => refreshClaudeIdentity(f.file, { lockTimeoutMs: 30 })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const row = await f.manager.spawn('claude-opus', f.root, null)
  expect(f.manager.rowById(row.id)).toMatchObject({ status: 'running', accountIdentityUnverified: true })
  expect(f.tmux.newDetachedSession).toHaveBeenCalledOnce()
  expect(readFileSync(target, 'utf8')).toBe(f.raw)
})
