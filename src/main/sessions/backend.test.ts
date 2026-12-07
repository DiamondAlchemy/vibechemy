import { afterEach, describe, expect, it, vi } from 'vitest'
import * as tmux from './tmux'
import * as backend from './backend'
import * as posix from './posixBackend'
import type { SessionBackend } from './backend'

describe('session backend indirection (backend.ts)', () => {
  afterEach(() => {
    backend.resetSessionBackend()
  })

  it('exports a forwarder for every function and re-exports every constant from tmux.ts', () => {
    const tmuxEntries = Object.entries(tmux)
    expect(tmuxEntries.length).toBeGreaterThan(0)

    for (const [name, value] of tmuxEntries) {
      expect(backend, `missing top-level export "${name}" on backend.ts`).toHaveProperty(name)
      expect(backend.sessionBackend, `missing property "${name}" on sessionBackend`).toHaveProperty(name)
      if (typeof value === 'function') {
        expect(typeof (backend as Record<string, unknown>)[name]).toBe('function')
        expect(typeof (backend.sessionBackend as Record<string, unknown>)[name]).toBe('function')
      } else {
        expect((backend as Record<string, unknown>)[name]).toBe(value)
        expect((backend.sessionBackend as Record<string, unknown>)[name]).toBe(value)
      }
    }
  })

  it('defaults to the POSIX adapter and forwards every call through setSessionBackend / resetSessionBackend', () => {
    expect(backend.getSessionBackend()).toBe(posix)

    const spies = new Map<string, ReturnType<typeof vi.fn>>()
    const fake: Record<string, unknown> = { SUBMIT_DELAY_MS: tmux.SUBMIT_DELAY_MS }
    for (const [name, value] of Object.entries(tmux)) {
      if (typeof value === 'function') {
        const fn = vi.fn(() => `result:${name}`)
        spies.set(name, fn)
        fake[name] = fn
      }
    }

    backend.setSessionBackend(fake as unknown as SessionBackend)
    expect(backend.getSessionBackend()).toBe(fake)

    for (const [name, spy] of spies) {
      const topFn = (backend as Record<string, unknown>)[name] as (...args: unknown[]) => unknown
      const facadeFn = (backend.sessionBackend as Record<string, unknown>)[name] as (...args: unknown[]) => unknown

      expect(topFn('arg1', 'arg2')).toBe(`result:${name}`)
      expect(facadeFn('arg3')).toBe(`result:${name}`)
      expect(spy).toHaveBeenCalledTimes(2)
      expect(spy).toHaveBeenNthCalledWith(1, 'arg1', 'arg2')
      expect(spy).toHaveBeenNthCalledWith(2, 'arg3')
    }

    // Resetting restores the POSIX adapter, which uses the same tmux socket.
    backend.resetSessionBackend()
    expect(backend.getSessionBackend()).toBe(posix)
    const socket = backend.tmuxSocket()
    expect(socket).toBe(tmux.tmuxSocket())
    expect(spies.get('tmuxSocket')).toHaveBeenCalledTimes(2)
  })

  it('binds the socket to the real tmux module in both directions while tmux is active', () => {
    const before = tmux.tmuxSocket()
    try {
      backend.setTmuxSocket('mc-facade-socket-a')
      expect(tmux.tmuxSocket()).toBe('mc-facade-socket-a')
      backend.sessionBackend.setTmuxSocket('mc-facade-socket-b')
      expect(tmux.tmuxSocket()).toBe('mc-facade-socket-b')

      tmux.setTmuxSocket('mc-facade-socket-c')
      expect(backend.tmuxSocket()).toBe('mc-facade-socket-c')
      expect(backend.sessionBackend.tmuxSocket()).toBe('mc-facade-socket-c')
    } finally {
      tmux.setTmuxSocket(before)
    }
  })
})
