import { beforeEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { openDatabase } from '../db/database'
import { SessionManager } from '../sessions/SessionManager'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ProjectStore } from '../projects/ProjectStore'
import { ControlPlane } from './ControlPlane'
import type { MergeService } from '../git/MergeService'
import type { ContextProvider } from '../context/ContextProvider'

const state = vi.hoisted(() => ({ order: [] as string[], trust: true, live: true, fail: false }))
vi.mock('../sessions/paneReady', () => ({ waitForPaneStable: async () => {} }))
vi.mock('../sessions/tmux', async (original) => ({
  ...(await original<typeof import('../sessions/tmux')>()),
  newDetachedSession: async () => {},
  releaseStartupOutput: async () => {},
  hasSession: async () => state.live,
  isPaneLive: async () => state.live,
  capturePane: async () =>
    state.trust
      ? 'Accessing workspace: /tmp/x\nQuick safety check: Is this a project you created or one you trust?\n❯ No, exit\n  Yes, I trust this folder\nEnter to confirm · Esc to cancel'
      : 'ready',
  sendKey: async (_name: string, key: string) => {
    state.order.push(`key:${key}`)
    if (key === 'Enter') state.trust = false
  },
  sendKeys: async (_name: string, text: string) => {
    state.order.push(`text:${text}`)
    if (state.trust || state.fail) state.live = false
    return { delivery: state.live ? 'submitted' : 'pane-gone' }
  }
}))

describe('control-plane first task trust', () => {
  beforeEach(() => {
    state.order = []
    state.trust = true
    state.live = true
    state.fail = false
  })
  it.each(['trust', 'ready', 'failed'] as const)(
    'handles the %s first-task path through the shared seam',
    async (mode) => {
      state.trust = mode === 'trust'
      state.fail = mode === 'failed'
      const db = openDatabase(':memory:')
      const sessions = new SessionManager(
        db,
        PresetRegistry.from([{ id: 'worker', name: 'Worker', command: 'claude', args: [], env: {} }]),
        undefined,
        { prepare: async () => {} } as unknown as ContextProvider
      )
      sessions.startupOverrides = { durationMs: 0 }
      const cp = new ControlPlane(sessions, {} as MergeService, new ProjectStore(db), () => {})
      try {
        const result = cp.spawnWorker({ presetId: 'worker', cwd: tmpdir(), task: 'BUILD THE FIXTURE' })
        if (mode === 'failed') {
          await expect(result).rejects.toThrow('first-task delivery failed')
          expect(sessions.list()).toEqual([])
        } else {
          await result
          expect(state.order).toEqual(
            mode === 'trust' ? ['key:Down', 'key:Enter', 'text:BUILD THE FIXTURE'] : ['text:BUILD THE FIXTURE']
          )
          expect(state.live).toBe(true)
        }
      } finally {
        db.close()
      }
    }
  )
})
