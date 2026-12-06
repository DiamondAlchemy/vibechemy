import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ControlPlane } from './ControlPlane'
import type { SessionManager } from '../sessions/SessionManager'
import type { MergeService } from '../git/MergeService'
import type { ProjectStore } from '../projects/ProjectStore'
import { DIALOG_KEYS } from '@shared/terminal/dialogKeys'
import * as tmux from '../sessions/tmux'
import { tmpdir } from 'node:os'

vi.mock('../sessions/tmux', () => ({
  setTmuxSocket: vi.fn(),
  sendKeys: vi.fn(),
  sendKey: vi.fn(),
  cancelCopyMode: vi.fn(),
  capturePane: vi.fn(),
  isPaneLive: vi.fn()
}))

function fixture(): { cp: ControlPlane; sessions: SessionManager } {
  const sessions = {
    get: vi.fn(() => ({ id: 'w', presetId: 'claude', tmuxName: 'mc_w', status: 'running' })),
    paneInputState: vi.fn(async () => ({ state: 'idle', sessionId: 'conversation' })),
    resolvePreset: () => ({ id: 'claude', command: 'claude', args: [], env: {} }),
    liveListWithInputState: vi.fn(async () => []),
    markExitedIfGone: vi.fn(async () => false),
    headroom: async () => ({ ptySlotsUsed: 0, ptySlotsMax: 511, memoryPressure: 100 })
  } as unknown as SessionManager
  return { sessions, cp: new ControlPlane(sessions, {} as MergeService, {} as ProjectStore, () => {}) }
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(tmux.sendKeys).mockResolvedValue({ delivery: 'submitted' })
  vi.mocked(tmux.isPaneLive).mockResolvedValue(true)
  vi.mocked(tmux.capturePane).mockResolvedValue(Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'))
})
afterEach(() => vi.useRealTimers())

describe('dialog-aware sends', () => {
  it.each(['a long task', ''])('refuses waiting panes before any typing, including %j', async (text) => {
    const { cp, sessions } = fixture()
    vi.mocked(sessions.paneInputState).mockResolvedValue({ state: 'waiting', sessionId: 'c', waitingFor: 'permission' })
    expect(await cp.sendToWorker('w', text)).toMatchObject({
      ok: false,
      delivery: 'blocked-dialog',
      waitingFor: 'permission'
    })
    expect(tmux.sendKeys).not.toHaveBeenCalled()
    expect(tmux.sendKey).not.toHaveBeenCalled()
  })
  it.each(['working', 'idle', 'unknown', null] as const)('allows the %s state', async (state) => {
    const { cp, sessions } = fixture()
    vi.mocked(sessions.paneInputState).mockResolvedValue(state ? { state, sessionId: null } : null)
    expect(await cp.sendToWorker('w', 'task')).toEqual({ ok: true, delivery: 'submitted' })
  })
  it.each(['staged', 'not-staged'] as const)('preserves %s composer diagnostics', async (delivery) => {
    const { cp } = fixture()
    vi.mocked(tmux.sendKeys).mockResolvedValue({ delivery, composer: '❯ prompt' })
    expect(await cp.sendToWorker('w', 'task')).toMatchObject({ ok: false, delivery, composer: '❯ prompt' })
  })
  it('preserves an explicit dialog refusal from the delivery seam', async () => {
    vi.mocked(tmux.sendKeys).mockResolvedValue({ delivery: 'blocked-dialog', waitingFor: 'picker' })
    expect(await fixture().cp.sendToWorker('w', 'task')).toMatchObject({
      ok: false,
      delivery: 'blocked-dialog',
      waitingFor: 'picker'
    })
  })
  it('does not type if the state probe fails', async () => {
    const { cp, sessions } = fixture()
    vi.mocked(sessions.paneInputState).mockRejectedValue(new Error('probe failed'))
    expect(await cp.sendToWorker('w', '')).toMatchObject({
      ok: false,
      message: expect.stringContaining('probe failed')
    })
    expect(tmux.sendKeys).not.toHaveBeenCalled()
  })
})

describe('answerDialog', () => {
  it.each(DIALOG_KEYS)('sends exactly one allowed key %s and returns twelve lines', async (key) => {
    vi.useFakeTimers()
    const { cp } = fixture()
    const pending = cp.answerDialog('w', key)
    await vi.advanceTimersByTimeAsync(400)
    const result = await pending
    expect(tmux.sendKey).toHaveBeenCalledExactlyOnceWith('mc_w', key)
    expect(tmux.sendKeys).not.toHaveBeenCalled()
    expect(tmux.cancelCopyMode).toHaveBeenCalledExactlyOnceWith('mc_w')
    expect(result).toEqual({ ok: true, pane: Array.from({ length: 12 }, (_, i) => `line ${i + 8}`).join('\n') })
  })
  it.each(['', '0', '10', 'Enter Down', 'Enter;kill-server', 'C-c', 'hello', 'y\n'])(
    'refuses %j without typing',
    async (key) => {
      expect(await fixture().cp.answerDialog('w', key)).toMatchObject({ ok: false })
      expect(tmux.sendKey).not.toHaveBeenCalled()
    }
  )
  it.each(['unknown', 'exited', 'failed', 'gone'])('refuses a %s worker', async (state) => {
    const { cp, sessions } = fixture()
    if (state === 'gone') vi.mocked(tmux.isPaneLive).mockResolvedValue(false)
    else if (state === 'unknown') vi.mocked(sessions.get).mockReturnValue(undefined)
    else vi.mocked(sessions.get).mockReturnValue({ ...sessions.get('w')!, status: state as 'exited' | 'failed' })
    expect(await cp.answerDialog('w', 'Enter')).toMatchObject({ ok: false })
    expect(tmux.sendKey).not.toHaveBeenCalled()
  })
})

it('maps additive roster fields without changing the existing prefix or project filter', async () => {
  const { cp, sessions } = fixture()
  const base = { id: 'w', presetId: 'claude', status: 'running', tmuxName: 'mc_w', cwd: '/tmp', lastSeenAt: 1000 }
  vi.mocked(sessions.liveListWithInputState).mockResolvedValue([
    {
      ...base,
      projectId: 'p',
      task: 'Review',
      taskState: 'blocked',
      owner: 'lead',
      input: {
        state: 'waiting',
        waitingFor: 'picker',
        lastActivityAt: '2026-10-14T00:00:00.000Z',
        paneName: 'reviewer',
        sessionId: 'c'
      }
    },
    { ...base, id: 'shell', projectId: null, input: null }
  ] as Awaited<ReturnType<SessionManager['liveListWithInputState']>>)
  const rows = await cp.listWorkers()
  expect(Object.keys(rows[0]).slice(0, 8)).toEqual([
    'workerId',
    'preset',
    'branch',
    'status',
    'isolated',
    'cwd',
    'accountProfileId',
    'claudeSessionId'
  ])
  expect(rows[0]).toMatchObject({
    tmuxName: 'mc_w',
    task: 'Review',
    taskState: 'blocked',
    owner: 'lead',
    inputState: 'waiting',
    waitingFor: 'picker',
    paneName: 'reviewer',
    lastActivityAt: '2026-10-14T00:00:00.000Z'
  })
  expect(rows[1]).toMatchObject({
    inputState: null,
    waitingFor: null,
    paneName: null,
    lastActivityAt: '1970-01-01T00:00:01.000Z'
  })
  expect(await cp.listWorkers('p')).toHaveLength(1)
})

it.each(['submitted', 'enter-sent'] as const)('accepts first-task %s success', async (delivery) => {
  const { sessions } = fixture()
  Object.assign(sessions, {
    spawn: async () => ({ id: 'w', tmuxName: 'mc_w', cwd: tmpdir() }),
    sendOpeningPrompt: async () => ({ delivery })
  })
  const cp = new ControlPlane(
    sessions,
    {} as MergeService,
    { listProjects: () => [] } as unknown as ProjectStore,
    () => {}
  )
  expect(await cp.spawnWorker({ presetId: 'claude', cwd: tmpdir(), task: 'task' })).toMatchObject({
    workerId: 'w'
  })
  expect(sessions.markExitedIfGone).not.toHaveBeenCalled()
})

it.each(['staged', 'not-staged', 'send-failed', 'pane-gone', 'blocked-dialog'] as const)(
  'reports first-task %s instead of claiming a successful spawn delivery',
  async (delivery) => {
    const { sessions } = fixture()
    if (delivery === 'not-staged') vi.mocked(sessions.markExitedIfGone).mockRejectedValue(new Error('probe failed'))
    Object.assign(sessions, {
      spawn: async () => ({ id: 'w', tmuxName: 'mc_w' }),
      sendOpeningPrompt: async () =>
        delivery === 'staged' || delivery === 'not-staged'
          ? { delivery, composer: 'blocked composer' }
          : delivery === 'send-failed'
            ? { delivery, error: 'send timed out' }
            : { delivery }
    })
    // Supply only the project lookup used when cwd is explicit.
    const withProjects = new ControlPlane(
      sessions,
      {} as MergeService,
      { listProjects: () => [] } as unknown as ProjectStore,
      () => {}
    )
    await expect(withProjects.spawnWorker({ presetId: 'claude', cwd: tmpdir(), task: 'task' })).rejects.toThrow(
      `first-task delivery failed: ${delivery}`
    )
    if (delivery === 'staged' || delivery === 'not-staged')
      await expect(
        withProjects.spawnWorker({ presetId: 'claude', cwd: tmpdir(), task: 'task' })
      ).rejects.toThrow('Composer: blocked composer')
  }
)
