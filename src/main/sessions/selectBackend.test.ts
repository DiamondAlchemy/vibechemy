import { describe, expect, it } from 'vitest'
import { resolveIdentity } from '../boot/identity'
import { selectBackend } from './selectBackend'

describe('selectBackend', () => {
  const prod = resolveIdentity(true, {})
  const dev = resolveIdentity(false, {})

  it('always selects host on Windows (dev and production, regardless of env)', () => {
    expect(selectBackend({ platform: 'win32', identity: prod, env: {} })).toBe('host')
    expect(selectBackend({ platform: 'win32', identity: dev, env: {} })).toBe('host')
    expect(selectBackend({ platform: 'win32', identity: prod, env: { MC_SESSION_BACKEND: 'tmux' } })).toBe('host')
  })

  it('selects tmux on macOS and Linux by default', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(selectBackend({ platform, identity: prod, env: {} })).toBe('tmux')
      expect(selectBackend({ platform, identity: dev, env: {} })).toBe('tmux')
      expect(selectBackend({ platform, identity: dev, env: { MC_SESSION_BACKEND: 'tmux' } })).toBe('tmux')
      expect(selectBackend({ platform, identity: dev, env: { MC_SESSION_BACKEND: 'other' } })).toBe('tmux')
    }
  })

  it('selects host on macOS and Linux only when dev identity AND MC_SESSION_BACKEND=host', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(selectBackend({ platform, identity: dev, env: { MC_SESSION_BACKEND: 'host' } })).toBe('host')
      // Packaged production never switches away from tmux on POSIX even if the env var is set.
      expect(selectBackend({ platform, identity: prod, env: { MC_SESSION_BACKEND: 'host' } })).toBe('tmux')
    }
  })
})
