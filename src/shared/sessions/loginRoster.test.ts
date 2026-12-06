import { expect, it, vi } from 'vitest'
import { LoginRosterCache, LoginSnapshotChanges } from './loginRoster'
import type { SessionRecord } from '../types'
it('serves staggered pane reads from one cached roster and keeps badges through census/read errors', () => {
  const read = vi.fn(() => [{ id: 'a', presetId: 'claude-opus', status: 'running' }] as SessionRecord[])
  const c = new LoginRosterCache(read)
  for (let i = 0; i < 17; i++) expect(c.get().counts['@default']).toBe(1)
  expect(read).toHaveBeenCalledTimes(1)
  read.mockImplementation(() => {
    throw new Error('tmux unavailable')
  })
  expect(c.refresh().counts['@default']).toBe(1)
})
it('emits account changes only for changed identities, verification state or counts', () => {
  const c = new LoginSnapshotChanges()
  const row = { id: 'p1', email: 'a', livePaneCount: 3, verifying: false }
  expect(c.changed([row])).toBe(true)
  expect(c.changed([row])).toBe(false)
  expect(c.changed([{ ...row, livePaneCount: 2 }])).toBe(true)
  expect(c.changed([{ ...row, email: 'b' }])).toBe(true)
  expect(c.changed([{ ...row, email: 'b', unverified: true }])).toBe(true)
  expect(c.changed([{ ...row, email: 'b', unverified: true }])).toBe(false)
})
