import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry, shellQuote } from '../presets/PresetRegistry'
import { trustClaudeFolder } from '../presets/claudeProfileConfig'
import { SessionManager, type TmuxApi } from './SessionManager'
import { addWorktree } from './worktree'
import { ControlPlane } from '../control/ControlPlane'
import { ProjectStore } from '../projects/ProjectStore'
import type { ContextProvider } from '../context/ContextProvider'
import type { MergeService } from '../git/MergeService'
import * as cliKind from '@shared/sessions/cliKind'

vi.mock('./worktree', () => ({
  isGitRepo: async () => true,
  currentRef: async () => 'main',
  addWorktree: vi.fn(async () => {}),
  provisionNodeModules: async () => {}
}))
const cleanup: (() => void)[] = []
afterEach(() => {
  vi.useRealTimers()
  cleanup
    .splice(0)
    .reverse()
    .forEach((fn) => fn())
  vi.restoreAllMocks()
  vi.mocked(addWorktree).mockReset()
})

function fixture(): {
  root: string
  db: ReturnType<typeof openDatabase>
  manager: SessionManager
  tmux: {
    newDetachedSession: Mock<TmuxApi['newDetachedSession']>
    sendKeys: Mock<TmuxApi['sendKeys']>
    sendKey: Mock<TmuxApi['sendKey']>
    killSession: Mock<TmuxApi['killSession']>
  }
  prepare: Mock<SessionManager['prepareClaudeProfile']>
  trust: Mock<SessionManager['trustClaudeFolder']>
  order: string[]
  cp: ControlPlane
  setScreen: (value: string) => void
} {
  const root = mkdtempSync(join(tmpdir(), 'mc-spawn-trust-'))
  const db = openDatabase(':memory:')
  cleanup.push(
    () => rmSync(root, { recursive: true, force: true }),
    () => db.close()
  )
  const order: string[] = []
  let screen = 'Ready for input'
  const tmux = {
    newDetachedSession: vi.fn<TmuxApi['newDetachedSession']>(async () => {
      expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 1 })
      order.push('launch')
    }),
    isPaneLive: async () => true,
    paneIdentity: async () => ({ paneId: '%1', pid: 100 }),
    capturePane: async () => screen,
    releaseStartupOutput: async () => {},
    killSession: vi.fn(async () => {}),
    sendKey: vi.fn(async (_name: string, key: string) => {
      order.push(key)
      if (key === 'Enter') screen = 'Ready for input'
    }),
    sendKeys: vi.fn(async (_name: string, text: string) => {
      order.push(`task:${text}`)
      return { delivery: 'submitted' as const }
    })
  }
  const worker = { id: 'claude', name: 'Claude', command: '/bin/claude', args: [], env: {} }
  const manager = new SessionManager(
    db,
    PresetRegistry.from([
      worker,
      { ...worker, id: 'profile-p1', claudeProfileId: 'p1' },
      { ...worker, id: 'briefed', openingPrompt: 'preset briefing' },
      { ...worker, id: 'codex', command: 'codex' },
      { ...worker, id: 'shell', command: 'sh' }
    ]),
    tmux as unknown as TmuxApi,
    { prepare: async () => {} } as unknown as ContextProvider,
    undefined,
    join(root, 'worktrees')
  )
  manager.startupOverrides = { durationMs: 0 }
  manager.paneStableOverrides = { floorMs: 0, maxWaitMs: 0 }
  manager.headroom = async () => ({ ptySlotsUsed: 0, ptySlotsMax: 511, memoryPressure: 100 })
  const prepare = vi.fn(async (id: string) => {
    order.push('prepare')
    return { CLAUDE_CONFIG_DIR: join(root, id, 'config'), CLAUDE_SECURESTORAGE_CONFIG_DIR: join(root, id) }
  })
  manager.prepareClaudeProfile = prepare
  const trust = vi.fn<SessionManager['trustClaudeFolder']>(async () => {
    order.push('trust')
    return true
  })
  manager.trustClaudeFolder = trust
  vi.mocked(addWorktree).mockImplementation(async () => {
    order.push('worktree')
  })
  const cp = new ControlPlane(manager, {} as MergeService, new ProjectStore(db), () => {})
  return {
    root,
    db,
    manager,
    tmux,
    prepare,
    trust,
    order,
    cp,
    setScreen: (value: string) => {
      screen = value
    }
  }
}

describe('Claude opening prompts establish folder trust before launch', () => {
  it.each(['claude', 'profile-p1'])('trusts the actual login and final isolated cwd for %s', async (preset) => {
    const f = fixture()
    const result = await f.cp.spawnWorker({ presetId: preset, cwd: f.root, isolate: true, task: 'GO' })
    expect(result.cwd).not.toBe(f.root)
    expect(f.trust).toHaveBeenCalledExactlyOnceWith(preset === 'claude' ? null : 'p1', result.cwd)
    expect(f.tmux.newDetachedSession.mock.calls[0]).toEqual(expect.arrayContaining([result.cwd]))
    expect(f.order).toEqual([...(preset === 'claude' ? [] : ['prepare']), 'worktree', 'trust', 'launch', 'task:GO'])
    expect(f.manager.rowById(result.workerId)).toMatchObject({ status: 'running', cwd: result.cwd, originRoot: f.root })
  })

  it.each([
    ['claude', undefined, null],
    ['profile-p1', undefined, 'p1'],
    ['profile-p1', null, null],
    ['claude', 'p2', 'p2']
  ] as const)('uses the selected login for %s overridden to %s', async (preset, override, expected) => {
    const f = fixture()
    await f.manager.spawn(preset, f.root, null, { task: 'GO', claudeProfileId: override })
    expect(f.trust).toHaveBeenCalledExactlyOnceWith(expected, f.root)
    const launch = f.tmux.newDetachedSession.mock.calls[0]
    // The launch line quotes the value the way the product does: a Windows path holds backslashes.
    if (expected) expect(launch[2]).toContain(`CLAUDE_CONFIG_DIR=${shellQuote(join(f.root, expected, 'config'))}`)
    else expect(launch[2]).not.toContain('CLAUDE_CONFIG_DIR=')
  })

  it.each([
    ['briefed', undefined, 'preset briefing'],
    ['briefed', 'override briefing', 'override briefing'],
    ['claude', 'explicit briefing', 'explicit briefing']
  ])('pre-trusts and sends the effective openingPrompt for %s: %s', async (preset, opening, expected) => {
    const f = fixture()
    await f.manager.spawn(preset!, f.root, null, { openingPrompt: opening })
    await vi.waitFor(() => expect(f.tmux.sendKeys).toHaveBeenCalled())
    expect(f.trust).toHaveBeenCalledExactlyOnceWith(null, f.root)
    expect(f.order).toEqual(['trust', 'launch', `task:${expected}`])
  })

  it.each([
    ['claude', {}],
    ['profile-p1', {}],
    ['claude', { task: ' \n ', openingPrompt: '  ' }],
    ['briefed', { openingPrompt: '' }],
    ['briefed', { openingPrompt: '  ' }],
    ['codex', { task: 'GO' }],
    ['shell', { task: 'GO' }]
  ] as const)('does not pre-trust %s with %j', async (preset, opts) => {
    const f = fixture()
    await f.manager.spawn(preset, f.root, null, opts)
    expect(f.trust).not.toHaveBeenCalled()
  })

  it('still trusts a task when the preset briefing is explicitly suppressed', async () => {
    const f = fixture()
    await f.manager.spawn('briefed', f.root, null, { openingPrompt: '', task: 'GO' })
    expect(f.trust).toHaveBeenCalledExactlyOnceWith(null, f.root)
    expect(f.tmux.sendKeys).not.toHaveBeenCalled() // task delivery belongs to ControlPlane
  })

  it('awaits the trust write with a row owning the worktree before tmux can launch', async () => {
    const f = fixture()
    let finish!: (value: boolean) => void
    f.trust.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve
        })
    )
    const pending = f.manager.spawn('claude', f.root, null, { isolate: true, task: 'GO' })
    await vi.waitFor(() => expect(f.trust).toHaveBeenCalled())
    expect(addWorktree).toHaveBeenCalledOnce()
    expect(f.db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect(f.tmux.newDetachedSession).not.toHaveBeenCalled()
    finish(true)
    await pending
    expect(f.tmux.newDetachedSession).toHaveBeenCalledOnce()
  })

  it('finishes profile preparation before creating a worktree, even with an opening task', async () => {
    const f = fixture()
    f.prepare.mockRejectedValueOnce(new Error('profile unavailable'))
    await expect(f.manager.spawn('profile-p1', f.root, null, { isolate: true, task: 'GO' })).rejects.toThrow(
      'profile unavailable'
    )
    expect(addWorktree).not.toHaveBeenCalled()
    expect(f.trust).not.toHaveBeenCalled()
    expect(f.tmux.newDetachedSession).not.toHaveBeenCalled()
    expect(f.db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 0 })
  })
})

const dialog =
  'Quick safety check: Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder\nEnter to confirm · Esc to cancel'
describe('trust persistence remains best-effort', () => {
  it('accepts a stable trust dialog before the readiness deadline even without a composer', async () => {
    const f = fixture()
    const row = await f.manager.spawn('claude', f.root, null)
    f.setScreen(dialog)
    // A selected dialog option may resemble a composer glyph. Exercise the trust signal
    // independently so readiness does not rely on that incidental resemblance.
    vi.spyOn(cliKind, 'hasCliComposer').mockImplementation((_command, snapshot) => snapshot === 'Ready for input')
    vi.useFakeTimers()
    f.manager.paneStableOverrides = { floorMs: 0, pollMs: 250, maxWaitMs: 30000 }
    const start = Date.now()
    const sending = f.manager.sendOpeningPrompt(row.tmuxName, 'GO')
    await vi.runAllTimersAsync()
    expect(await sending).toEqual({ delivery: 'submitted' })
    expect(Date.now() - start).toBeLessThan(1000)
    expect(f.order.slice(-3)).toEqual(['Down', 'Enter', 'task:GO'])
  })
  it('retains ownership of an isolated worktree even if both trust and launch fail', async () => {
    const f = fixture()
    f.trust.mockRejectedValueOnce(new Error('locked'))
    f.tmux.newDetachedSession.mockRejectedValueOnce(new Error('launch failed'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(f.manager.spawn('claude', f.root, null, { isolate: true, task: 'GO' })).rejects.toThrow(
      'launch failed'
    )
    expect(f.db.prepare('SELECT status, branch, origin_root FROM sessions').get()).toEqual({
      status: 'failed',
      branch: expect.any(String),
      origin_root: f.root
    })
    expect(f.tmux.killSession).toHaveBeenCalledOnce()
  })
  it('reports a failed trust write in the spawn result instead of only logging it', async () => {
    const f = fixture()
    f.trust.mockRejectedValueOnce(new Error('EPERM: operation not permitted, fsync'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const result = await f.cp.spawnWorker({ presetId: 'claude', cwd: f.root, task: 'GO' })
    expect(result.folderTrust).toBe('not recorded: Error: EPERM: operation not permitted, fsync')
    expect(f.trust).toHaveBeenCalledOnce()
    expect(f.order).toEqual(['launch', 'task:GO'])
  })
  it('names the failed trust write when the first task then cannot be delivered', async () => {
    const f = fixture()
    f.trust.mockRejectedValueOnce(new Error('EPERM: operation not permitted, fsync'))
    f.tmux.sendKeys.mockResolvedValueOnce({ delivery: 'not-staged', composer: 'No, exit' })
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await expect(f.cp.spawnWorker({ presetId: 'claude', cwd: f.root, task: 'GO' })).rejects.toThrow(
      /first-task delivery failed: not-staged\nComposer: No, exit\nFolder trust not recorded: Error: EPERM/
    )
  })
  it('omits folderTrust when the write succeeded', async () => {
    const f = fixture()
    const result = await f.cp.spawnWorker({ presetId: 'claude', cwd: f.root, task: 'GO' })
    expect(result).not.toHaveProperty('folderTrust')
  })
  it.each(['lock', 'malformed', 'symlink', 'hardlink', 'missing'] as const)(
    '%s config keeps a row-owned isolated pane and the anchored task fallback',
    async (kind) => {
      const f = fixture()
      const file = join(f.root, '.claude.json')
      const raw = kind === 'malformed' ? '{broken' : '{ "keep": 1e2 }'
      if (kind !== 'missing') writeFileSync(file, raw)
      if (kind === 'lock') mkdirSync(file + '.lock')
      if (kind === 'symlink' || kind === 'hardlink') {
        rmSync(file)
        writeFileSync(file + '.target', raw)
        if (kind === 'symlink') symlinkSync(file + '.target', file)
        else linkSync(file + '.target', file)
      }
      f.manager.trustClaudeFolder = async (_id, cwd) => {
        f.order.push('trust')
        return trustClaudeFolder(file, cwd, { lockTimeoutMs: 20 })
      }
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      f.setScreen(dialog)
      const result = await f.cp.spawnWorker({ presetId: 'claude', cwd: f.root, isolate: true, task: 'GO' })
      expect(warn).toHaveBeenCalled()
      expect(f.order).toEqual(['worktree', 'trust', 'launch', 'Down', 'Enter', 'task:GO'])
      expect(f.manager.rowById(result.workerId)).toMatchObject({ status: 'running', branch: expect.any(String) })
      expect(f.tmux.killSession).not.toHaveBeenCalled()
      if (kind === 'missing') expect(existsSync(file)).toBe(false)
      else expect(readFileSync(file, 'utf8')).toBe(raw)
    }
  )

  it('never sends blind acceptance keys or the task when the short pane omits Yes', async () => {
    const f = fixture()
    f.trust.mockRejectedValueOnce(new Error('locked'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    f.setScreen('Quick safety check\n❯ No, exit\nEnter to confirm · Esc to cancel')
    await expect(f.cp.spawnWorker({ presetId: 'claude', cwd: f.root, task: 'GO' })).rejects.toThrow(
      /first-task delivery failed: blocked-dialog\nWaiting for: folder trust: Quick safety check \(selected: No, exit\)\nFolder trust not recorded: Error: locked/
    )
    expect(f.tmux.sendKey).not.toHaveBeenCalled()
    expect(f.tmux.sendKeys).not.toHaveBeenCalled()
    expect(f.tmux.killSession).not.toHaveBeenCalled()
  })
  it('answers send_to_worker with blocked-dialog while the short pane shows the trust question', async () => {
    const f = fixture()
    const row = await f.manager.spawn('claude', f.root, null)
    f.manager.discoverClaudeConversation = async () => ({ state: 'unknown', sessionId: null })
    f.setScreen('Quick safety check\n❯ No, exit\nEnter to confirm · Esc to cancel')
    expect(await f.cp.sendToWorker(row.id, 'GO')).toEqual({
      ok: false,
      delivery: 'blocked-dialog',
      waitingFor: 'folder trust: Quick safety check (selected: No, exit)',
      message: `worker ${row.id} is waiting for an answer: folder trust: Quick safety check (selected: No, exit). Use answer_dialog with one named key.`
    })
    expect(f.tmux.sendKeys).not.toHaveBeenCalled()
  })
})
