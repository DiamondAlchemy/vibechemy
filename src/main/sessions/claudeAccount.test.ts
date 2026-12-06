import { describe, it, expect } from 'vitest'
import { ClaudeLoginWatch, type LoginWatchDeps } from './claudeAccount'

function fakeFile(): { deps: LoginWatchDeps; set: (email: string | null) => void; reads: () => number } {
  let stamp = 0
  let email: string | null = null
  let missing = true
  let reads = 0
  return {
    deps: {
      stamp: () => (missing ? null : String(stamp)),
      read: () => {
        reads++
        return email
      }
    },
    set: (e) => {
      missing = false
      stamp++
      email = e
    },
    reads: () => reads
  }
}

describe('ClaudeLoginWatch', () => {
  it('first tick seeds the baseline and never alarms', () => {
    const f = fakeFile()
    f.set('a@x.com')
    const w = new ClaudeLoginWatch(f.deps)
    expect(w.tick()).toEqual({ changed: false, from: null, to: 'a@x.com' })
  })

  it('reports changed exactly when the identity flips', () => {
    const f = fakeFile()
    f.set('a@x.com')
    const w = new ClaudeLoginWatch(f.deps)
    w.tick()
    expect(w.tick().changed).toBe(false) // unchanged file — stamp gate
    f.set('b@x.com')
    expect(w.tick()).toEqual({ changed: true, from: 'a@x.com', to: 'b@x.com' })
    expect(w.tick().changed).toBe(false)
  })

  it('a rewrite that keeps the same account stays silent (token refresh)', () => {
    const f = fakeFile()
    f.set('a@x.com')
    const w = new ClaudeLoginWatch(f.deps)
    w.tick()
    f.set('a@x.com') // new stamp, same identity
    expect(w.tick().changed).toBe(false)
  })

  it('only re-reads the file when the fingerprint moves', () => {
    const f = fakeFile()
    f.set('a@x.com')
    const w = new ClaudeLoginWatch(f.deps)
    w.tick()
    w.tick()
    w.tick()
    expect(f.reads()).toBe(1)
    f.set('a@x.com')
    w.tick()
    expect(f.reads()).toBe(2)
  })

  it('missing file → null identity, and a later appearance is a change', () => {
    const f = fakeFile()
    const w = new ClaudeLoginWatch(f.deps)
    expect(w.tick()).toEqual({ changed: false, from: null, to: null })
    expect(w.tick().changed).toBe(false)
    f.set('a@x.com')
    expect(w.tick()).toEqual({ changed: true, from: null, to: 'a@x.com' })
  })

  it('current() is stat-fresh: a spawn right after /login sees the new account', () => {
    const f = fakeFile()
    f.set('a@x.com')
    const w = new ClaudeLoginWatch(f.deps)
    expect(w.current()).toBe('a@x.com')
    f.set('b@x.com')
    expect(w.current()).toBe('b@x.com')
  })
})
