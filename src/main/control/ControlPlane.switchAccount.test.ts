import { describe, expect, it, vi } from 'vitest'
import { ControlPlane } from './ControlPlane'
import type { SessionManager } from '../sessions/SessionManager'
import type { MergeService } from '../git/MergeService'
import type { ProjectStore } from '../projects/ProjectStore'

function fixture(platform: NodeJS.Platform): {
  cp: ControlPlane
  switchAccount: ReturnType<typeof vi.fn>
  changed: ReturnType<typeof vi.fn>
} {
  const switchAccount = vi.fn(async () => ({ ok: true, sessionId: 'w1', conversationId: null }))
  const changed = vi.fn()
  const sessions = { switchAccount } as unknown as SessionManager
  const cp = new ControlPlane(sessions, {} as MergeService, {} as ProjectStore, () => {}, changed)
  cp.platform = platform
  return { cp, switchAccount, changed }
}

describe('switch account in a running pane', () => {
  it('is refused on Windows before the pane is touched, with what to do instead', async () => {
    const f = fixture('win32')
    for (const interruptConfirmed of [false, true])
      expect(await f.cp.switchAccount('w1', 'p2', interruptConfirmed)).toEqual({
        ok: false,
        message: 'Switch account is not available on Windows yet. Start a new pane from the account’s chip.'
      })
    expect(await f.cp.switchAccount('w1', null)).toMatchObject({ ok: false })
    expect(f.switchAccount).not.toHaveBeenCalled()
    expect(f.changed).not.toHaveBeenCalled()
  })

  it.each(['darwin', 'linux'] as const)('relaunches the pane in place on %s as before', async (platform) => {
    const f = fixture(platform)
    expect(await f.cp.switchAccount('w1', 'p2', true)).toEqual({ ok: true, sessionId: 'w1', conversationId: null })
    expect(f.switchAccount).toHaveBeenCalledExactlyOnceWith('w1', 'p2', true)
    expect(f.changed).toHaveBeenCalledOnce()
  })
})
