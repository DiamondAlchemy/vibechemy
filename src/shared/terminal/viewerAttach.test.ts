import { describe, it, expect, vi } from 'vitest'
import { attachViewerSafely, runFreshViewerResize, type FreshViewerResizeDeps } from './viewerAttach'

describe('attachViewerSafely', () => {
  it('passes success through', async () => {
    expect(await attachViewerSafely(async () => ({ ok: true }))).toEqual({ ok: true })
  })
  it('turns a failure reply into a readable in-pane message', async () => {
    const r = await attachViewerSafely(async () => ({
      ok: false,
      kind: 'pty-exhausted',
      message: 'pty table exhausted: 511 of 511 pseudo-terminals in use on this Mac',
      reason: 'posix_spawnp failed.',
      headroom: null
    }))
    expect(r).toEqual({
      ok: false,
      kind: 'pty-exhausted',
      message: 'pty table exhausted: 511 of 511 pseudo-terminals in use on this Mac (posix_spawnp failed.)'
    })
  })
  it('turns a rejected IPC into a failure instead of an unhandled rejection', async () => {
    const r = await attachViewerSafely(async () => {
      throw new Error('ipc gone')
    })
    expect(r).toEqual({ ok: false, kind: 'unknown', message: 'attach failed: ipc gone' })
  })
})

describe('runFreshViewerResize', () => {
  function deps(reply: 'ok' | 'fail'): { calls: string[]; d: FreshViewerResizeDeps } {
    const calls: string[] = []
    return {
      calls,
      d: {
        detach: vi.fn(async () => void calls.push('detach')),
        isDisposed: () => false,
        prepare: vi.fn(() => void calls.push('prepare')),
        attach: vi.fn(async () => {
          calls.push('attach')
          return reply === 'ok'
            ? ({ ok: true } as const)
            : ({ ok: false, kind: 'unknown', message: 'spawn failed', reason: 'spawn failed', headroom: null } as const)
        }),
        commit: vi.fn(() => void calls.push('commit')),
        fail: vi.fn(() => void calls.push('fail'))
      }
    }
  }
  it('commits the new geometry only after the replacement viewer attached', async () => {
    const { d, calls } = deps('ok')
    await runFreshViewerResize({ cols: 90, rows: 30 }, d)
    expect(calls).toEqual(['detach', 'prepare', 'attach', 'commit'])
  })
  it('a failed replacement never leaves a silent blank: it reports and does not commit', async () => {
    const { d, calls } = deps('fail')
    await runFreshViewerResize({ cols: 90, rows: 30 }, d)
    expect(calls).toEqual(['detach', 'prepare', 'attach', 'fail'])
    expect(d.fail).toHaveBeenCalledWith({ ok: false, kind: 'unknown', message: 'spawn failed' })
  })
  it('stops after detach when the pane unmounted meanwhile', async () => {
    const { d, calls } = deps('ok')
    await runFreshViewerResize({ cols: 90, rows: 30 }, { ...d, isDisposed: () => true })
    expect(calls).toEqual(['detach'])
  })
})
