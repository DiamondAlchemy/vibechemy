import { beforeEach, describe, expect, it, vi } from 'vitest'
import { homedir } from 'node:os'
import * as pty from 'node-pty'

// A fake node-pty whose spawn can be told to throw, the way node-pty 1.1.0 does ("posix_spawnp
// failed.") when the Mac-wide pty table is full.
const fakePty = vi.hoisted(() => ({
  throwNext: 0,
  clients: [] as Array<{ emitExit: () => void; resize: ReturnType<typeof vi.fn> }>
}))

vi.mock('node-pty', () => ({
  spawn: vi.fn(() => {
    if (fakePty.throwNext > 0) {
      fakePty.throwNext--
      throw new Error('posix_spawnp failed.')
    }
    let exitCb: (event: { exitCode: number }) => void = () => {}
    const resize = vi.fn()
    fakePty.clients.push({ emitExit: () => exitCb({ exitCode: 1 }), resize })
    return {
      onData: () => ({ dispose: () => {} }),
      onExit: (cb: (event: { exitCode: number }) => void) => {
        exitCb = cb
        return { dispose: () => {} }
      },
      write: vi.fn(),
      resize,
      kill: vi.fn()
    }
  })
}))

import { PtyBridge } from './PtyBridge'
import { setTmuxSocket, tmuxSocket } from './tmux'

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('PtyBridge attach failures are reported, never a silent blank', () => {
  beforeEach(() => {
    fakePty.throwNext = 0
    fakePty.clients = []
  })

  it('returns a typed failure when spawn throws and cleans the per-session maps', () => {
    const bridge = new PtyBridge(
      () => {},
      () => {}
    )
    fakePty.throwNext = 1
    const r = bridge.attach('s1', 'tmux-s1', 80, 24, 'v1')
    expect(r).toEqual({ ok: false, reason: 'posix_spawnp failed.', kind: 'unknown' })
    // Maps cleaned: a later attach is a FIRST attach again (fresh tail), and it succeeds.
    const internals = bridge as unknown as { attachInfo: Map<string, unknown>; renderedTails: Map<string, unknown> }
    expect(internals.attachInfo.has('s1')).toBe(false)
    expect(internals.renderedTails.has('s1')).toBe(false)
    expect(bridge.attach('s1', 'tmux-s1', 80, 24, 'v2')).toEqual({ ok: true })
  })

  it('reports ok for a successful attach and for an already-attached session', () => {
    const bridge = new PtyBridge(
      () => {},
      () => {}
    )
    expect(bridge.attach('s1', 't', 80, 24, 'v1')).toEqual({ ok: true })
    expect(bridge.attach('s1', 't', 80, 24, 'v1')).toEqual({ ok: true })
  })

  it('attaches from the user home even when the GUI environment omits HOME', () => {
    vi.stubEnv('HOME', undefined)
    try {
      const bridge = new PtyBridge(
        () => {},
        () => {}
      )
      expect(bridge.attach('s1', 't', 80, 24)).toEqual({ ok: true })
      expect(pty.spawn).toHaveBeenLastCalledWith('tmux', expect.any(Array), expect.objectContaining({ cwd: homedir() }))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('the default viewer spawns the tmux attach client with the full option set', () => {
    const before = tmuxSocket()
    setTmuxSocket('mc-viewer-options-test')
    try {
      const bridge = new PtyBridge(
        () => {},
        () => {}
      )
      expect(bridge.attach('s1', 'mc_t', 132, 43)).toEqual({ ok: true })
      expect(pty.spawn).toHaveBeenLastCalledWith(
        'tmux',
        [
          '-u',
          '-L',
          'mc-viewer-options-test',
          'set-option',
          '-w',
          '-u',
          '-t',
          'mc_t',
          'window-size',
          ';',
          'attach-session',
          '-t',
          'mc_t'
        ],
        { name: 'xterm-256color', cols: 132, rows: 43, cwd: homedir(), env: process.env }
      )
      expect(vi.mocked(pty.spawn).mock.lastCall![2]!.env).toBe(process.env)
    } finally {
      setTmuxSocket(before)
    }
  })

  it('the self-heal path emits the failure instead of swallowing it', async () => {
    const failures: Array<{ id: string; reason: string; viewerId: string }> = []
    let scheduled: (() => void) | null = null
    const bridge = new PtyBridge(
      () => {},
      () => {},
      () => 0,
      async () => true, // session alive → heal
      (fn) => {
        scheduled = fn
      }
    )
    bridge.onViewerFailed = (id, failure, viewerId) => failures.push({ id, reason: failure.reason, viewerId })
    expect(bridge.attach('s1', 't', 80, 24, 'v1')).toEqual({ ok: true })
    fakePty.throwNext = 1
    fakePty.clients[0].emitExit() // involuntary client death
    await flush()
    expect(scheduled).not.toBeNull()
    scheduled!()
    await flush()
    expect(failures).toEqual([{ id: 's1', reason: 'posix_spawnp failed.', viewerId: 'v1' }])
    // A failed HEAL keeps the blackbox tail the first viewer already rendered.
    const internals = bridge as unknown as { renderedTails: Map<string, string> }
    expect(internals.renderedTails.has('s1')).toBe(true)
  })

  it('a liveness probe that rejects during the heal is reported too', async () => {
    const failures: string[] = []
    let scheduled: (() => void) | null = null
    let calls = 0
    const bridge = new PtyBridge(
      () => {},
      () => {},
      () => 0,
      async () => {
        calls++
        if (calls > 1) throw new Error('tmux has-session timed out')
        return true
      },
      (fn) => {
        scheduled = fn
      }
    )
    bridge.onViewerFailed = (_id, failure) => failures.push(failure.reason)
    bridge.attach('s1', 't', 80, 24, 'v1')
    fakePty.clients[0].emitExit()
    await flush()
    scheduled!()
    await flush()
    expect(failures).toEqual(['tmux has-session timed out'])
  })

  it('warns (not silently swallows) when a client resize throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const bridge = new PtyBridge(
      () => {},
      () => {}
    )
    bridge.attach('s1', 't', 80, 24, 'v1')
    fakePty.clients[0].resize.mockImplementation(() => {
      throw new Error('Usage: pty.resize(fd, cols, rows)')
    })
    bridge.resize('s1', 100, 30)
    expect(warn).toHaveBeenCalled()
    expect(String(warn.mock.calls[0].join(' '))).toContain('Usage: pty.resize')
    warn.mockRestore()
  })
})
