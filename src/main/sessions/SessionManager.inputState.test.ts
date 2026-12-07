import { afterEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { InputPaneCensus } from './tmux'

const sid = 'ab222222-2222-4222-8222-222222222222'
const NARROW_TRUST =
  'Quick safety check: Is this a project\nyou created or one you trust? (Like\nSecurity guide\n❯ No, exit\nEnter to confirm · Esc to cancel\n'
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function fixture(): {
  manager: SessionManager
  tmux: TmuxApi
  db: ReturnType<typeof openDatabase>
  add: (id: string, preset?: string, profile?: string | null) => void
} {
  const db = openDatabase(':memory:')
  cleanups.push(() => db.close())
  const tmux = {
    paneIdentity: vi.fn(async () => ({ paneId: '%1', pid: 100 })),
    listInputPanes: vi.fn(async (): Promise<InputPaneCensus> => ({ ok: true, live: [], activePids: new Map() })),
    listLiveSessions: vi.fn(),
    capturePane: vi.fn(async () => '❯ '),
    sendKeys: vi.fn(async () => ({ delivery: 'submitted' as const }))
  } as unknown as TmuxApi
  const worker = { id: 'claude', name: 'Claude', command: 'claude', args: [], env: {} }
  const manager = new SessionManager(
    db,
    PresetRegistry.from([
      worker,
      { ...worker, id: 'profile-p1', claudeProfileId: 'p1' },
      { ...worker, id: 'codex', command: 'codex' }
    ]),
    tmux
  )
  const add = (id: string, preset = 'claude', profile: string | null = null): void => {
    db.prepare(
      'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at,account_profile_id) VALUES (?,?,?,?,?,?,?,?,?)'
    ).run(id, preset, `mc_${id}`, '/tmp', id, 'running', 1, 1, profile)
  }
  return { manager, tmux, db, add }
}

describe('pane input registry', () => {
  it('exposes the current conversation and dialog evidence, not the launch UUID', async () => {
    const { manager, add } = fixture()
    add('w')
    manager.discoverClaudeConversation = vi.fn<SessionManager['discoverClaudeConversation']>(async () => ({
      state: 'waiting',
      sessionId: sid,
      waitingFor: 'picker',
      lastActivityAt: '2026-10-14T01:00:00.000Z',
      paneName: 'review',
      pid: 100
    }))
    expect(await manager.paneInputState('w')).toEqual({
      state: 'waiting',
      sessionId: sid,
      waitingFor: 'picker',
      lastActivityAt: '2026-10-14T01:00:00.000Z',
      paneName: 'review'
    })
  })
  it('does not probe non-Claude or unknown workers; missing Claude processes remain unknown', async () => {
    const { manager, tmux, add } = fixture()
    add('codex', 'codex')
    expect(await manager.paneInputState('codex')).toBeNull()
    expect(await manager.paneInputState('missing')).toBeNull()
    expect(tmux.paneIdentity).not.toHaveBeenCalled()
    add('w')
    vi.mocked(tmux.paneIdentity).mockResolvedValue(null)
    expect(await manager.paneInputState('w')).toEqual({ state: 'unknown', sessionId: null })
  })
  it('returns unknown without process discovery for a retained pane with no PID', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    vi.mocked(tmux.paneIdentity).mockResolvedValue({ paneId: '%1', pid: null })
    const discover = vi.spyOn(manager, 'discoverClaudeConversation')
    expect(await manager.paneInputState('w')).toEqual({ state: 'unknown', sessionId: null })
    expect(discover).not.toHaveBeenCalled()
  })
  it('enriches sixteen panes using one census, one process listing, and one registry read per Claude', async () => {
    const { manager, tmux, add } = fixture()
    const root = await fs.mkdtemp(join(tmpdir(), 'mc-input-state-'))
    cleanups.push(() => fs.rm(root, { recursive: true, force: true }))
    manager.claudeHome = root
    const pids = new Map<string, number>()
    const processes = Array.from({ length: 16 }, (_, i) => ({ pid: 100 + i, ppid: 1, startedAt: 1000 }))
    for (let i = 0; i < 16; i++) {
      const id = `w${i}`
      add(id, i < 8 ? 'claude' : 'codex', i === 0 ? 'p1' : null)
      pids.set(`mc_${id}`, 100 + i)
      if (i >= 8) continue
      const dir = join(manager.claudeConfigDir(i === 0 ? 'p1' : null), 'sessions')
      await fs.mkdir(dir, { recursive: true })
      await fs.writeFile(
        join(dir, `${100 + i}.json`),
        JSON.stringify({
          pid: 100 + i,
          startedAt: 1200,
          sessionId: sid,
          status: i === 0 ? 'waiting' : 'idle',
          waitingFor: i === 0 ? 'permission' : undefined,
          statusUpdatedAt: 2000,
          updatedAt: 3000,
          name: id
        })
      )
    }
    manager.claudeProcesses = vi.fn(async () => processes)
    vi.mocked(tmux.listInputPanes).mockResolvedValue({ ok: true, live: [...pids.keys()], activePids: pids })
    const reads = vi.spyOn(fs, 'open')
    const rows = await manager.liveListWithInputState()
    expect(rows).toHaveLength(16)
    expect(rows[0].input).toMatchObject({
      state: 'waiting',
      waitingFor: 'permission',
      lastActivityAt: '1970-01-01T00:00:02.000Z',
      paneName: 'w0'
    })
    expect(rows[8].input).toBeNull()
    expect(tmux.listInputPanes).toHaveBeenCalledOnce()
    expect(manager.claudeProcesses).toHaveBeenCalledOnce()
    expect(reads).toHaveBeenCalledTimes(8)
    expect(tmux.paneIdentity).not.toHaveBeenCalled()
    expect(tmux.listLiveSessions).not.toHaveBeenCalled()
  })
  it('does not read the process table when no Claude pane exists', async () => {
    const { manager, tmux, add } = fixture()
    add('c', 'codex')
    manager.claudeProcesses = vi.fn(async () => [])
    vi.mocked(tmux.listInputPanes).mockResolvedValue({ ok: true, live: ['mc_c'], activePids: new Map([['mc_c', 1]]) })
    expect((await manager.liveListWithInputState()).map((r) => r.input)).toEqual([null])
    expect(manager.claudeProcesses).not.toHaveBeenCalled()
  })
  it('keeps durable live rows when the richer census fails', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    manager.claudeProcesses = async () => []
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.mocked(tmux.listInputPanes).mockResolvedValue({ ok: false, error: 'census failed' })
    await expect(manager.liveListWithInputState()).rejects.toThrow('census failed')
    expect(manager.rowById('w')?.status).toBe('running')
  })
  it('reports a trust question from the pane text when Claude has no registry entry yet', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    manager.discoverClaudeConversation = vi.fn(async () => ({ state: 'unknown' as const, sessionId: null }))
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST)
    expect(await manager.paneInputState('w')).toEqual({
      state: 'waiting',
      sessionId: null,
      waitingFor: 'folder trust: Quick safety check (selected: No, exit)'
    })
    expect(tmux.capturePane).toHaveBeenCalledExactlyOnceWith('mc_w', 25)
  })
  it('leaves registry evidence alone and reads the pane only when the registry is silent', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST)
    manager.discoverClaudeConversation = vi.fn(async () => ({ state: 'working' as const, sessionId: sid }))
    expect(await manager.paneInputState('w')).toMatchObject({ state: 'working' })
    expect(tmux.capturePane).not.toHaveBeenCalled()
    manager.discoverClaudeConversation = vi.fn(async () => ({ state: 'unknown' as const, sessionId: null }))
    vi.mocked(tmux.capturePane).mockResolvedValue('❯ ')
    expect(await manager.paneInputState('w')).toEqual({ state: 'unknown', sessionId: null })
    vi.mocked(tmux.capturePane).mockRejectedValue(new Error('capture failed'))
    expect(await manager.paneInputState('w')).toEqual({ state: 'unknown', sessionId: null })
  })
  it('trusts a registry that knows the session even when its status is unrecognised', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST)
    manager.discoverClaudeConversation = vi.fn(async () => ({
      state: 'unknown' as const,
      sessionId: sid,
      paneName: 'healthy-worker'
    }))
    expect(await manager.paneInputState('w')).toMatchObject({ state: 'unknown', sessionId: sid })
    expect(tmux.capturePane).not.toHaveBeenCalled()
  })
  it('reports a caret-less short trust question as ready at once instead of after the deadline', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    // Without the trust question counting as ready this waits the full 30 s and the test times out.
    manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 30000 }
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST.replace('❯ No, exit', 'No, exit'))
    expect(await manager.sendOpeningPrompt('mc_w', 'task')).toEqual({
      delivery: 'blocked-dialog',
      waitingFor: 'folder trust: Quick safety check'
    })
    expect(vi.mocked(tmux.capturePane).mock.calls.length).toBeLessThan(5)
  })
  it('applies the short trust recognition only to Claude panes', async () => {
    const { manager, tmux, add } = fixture()
    add('c', 'codex')
    manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 0 }
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST)
    expect(await manager.sendOpeningPrompt('mc_c', 'task')).toEqual({ delivery: 'submitted' })
    expect(tmux.sendKeys).toHaveBeenCalledExactlyOnceWith('mc_c', 'task')
  })
  it('lists a Claude pane on its trust question as waiting', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    add('x')
    manager.claudeProcesses = async () => []
    vi.mocked(tmux.listInputPanes).mockResolvedValue({
      ok: true,
      live: ['mc_w', 'mc_x'],
      activePids: new Map([['mc_w', 100]])
    })
    vi.mocked(tmux.capturePane).mockImplementation(async (name) => (name === 'mc_w' ? NARROW_TRUST : '❯ '))
    const rows = await manager.liveListWithInputState()
    expect(rows.find((r) => r.id === 'w')?.input).toEqual({
      state: 'waiting',
      sessionId: null,
      waitingFor: 'folder trust: Quick safety check (selected: No, exit)'
    })
    expect(rows.find((r) => r.id === 'x')?.input).toEqual({ state: 'unknown', sessionId: null })
  })
  it('does not type a first task into a trust question it cannot answer', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 0 }
    vi.mocked(tmux.capturePane).mockResolvedValue(NARROW_TRUST)
    expect(await manager.sendOpeningPrompt('mc_w', 'task')).toEqual({
      delivery: 'blocked-dialog',
      waitingFor: 'folder trust: Quick safety check (selected: No, exit)'
    })
    expect(tmux.sendKeys).not.toHaveBeenCalled()
  })
  it('passes the actual preset composer predicate to opening-prompt readiness', async () => {
    const { manager, tmux, add } = fixture()
    add('w')
    // Fake time: the deadline counts only the polls, so a stalled host can never reach it, and a
    // predicate that never matches still ends at the deadline, at once. Without the predicate the
    // wait ends at the second stable banner.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 100 }
      vi.mocked(tmux.capturePane)
        .mockResolvedValueOnce('banner')
        .mockResolvedValueOnce('banner')
        .mockResolvedValueOnce('❯ ')
      const sent = manager.sendOpeningPrompt('mc_w', 'task')
      await vi.runAllTimersAsync()
      await sent
      expect(tmux.capturePane).toHaveBeenCalledTimes(5) // four readiness captures, then the trust check
      expect(tmux.sendKeys).toHaveBeenCalledExactlyOnceWith('mc_w', 'task')
    } finally {
      vi.useRealTimers()
    }
  })
})
