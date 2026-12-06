import { describe, expect, it } from 'vitest'
import type { SessionRecord } from '../types'
import { liveLoginCounts, LoginChanges, loginVerificationState } from './sharedLogins'

const row = (id: string, profile: string | null, presetId = 'claude-opus', status = 'running'): SessionRecord =>
  ({ id, accountProfileId: profile, presetId, status }) as SessionRecord
describe('shared login visibility', () => {
  it('counts login stores, including default, legacy profile panes and detached panes, not matching email addresses', () => {
    expect(
      liveLoginCounts([
        row('a', 'p1'),
        row('b', 'p1', 'orchestrator', 'detached'),
        row('c', null),
        row('d', null, 'profile-p2-orch'),
        row('e', 'p1', 'claude-opus', 'exited'),
        row('f', null, 'codex')
      ])
    ).toEqual({ p1: 2, '@default': 1, p2: 1 })
  })
  it('announces one actual identity flip with the current shared count', () => {
    const changes = new LoginChanges()
    expect(changes.observe([{ id: 'p1', label: 'Personal', email: 'old@example.com', livePaneCount: 5 }])).toEqual([])
    expect(changes.observe([{ id: 'p1', label: 'Personal', email: 'new@example.com', livePaneCount: 5 }])).toEqual([
      'Personal was re-logged: old@example.com -> new@example.com; 5 panes use this login. To change only one pane, use Switch account.'
    ])
    expect(changes.observe([{ id: 'p1', label: 'Personal', email: 'new@example.com', livePaneCount: 5 }])).toEqual([])
  })
  it('on Windows points to a new pane from the other account, never to Switch account', () => {
    const changes = new LoginChanges('win32')
    changes.observe([{ id: 'p1', label: 'Personal', email: 'old@example.com', livePaneCount: 2 }])
    expect(changes.observe([{ id: 'p1', label: 'Personal', email: 'new@example.com', livePaneCount: 2 }])).toEqual([
      "Personal was re-logged: old@example.com -> new@example.com; 2 panes use this login. To use another account in a pane, start a new pane from that account's chip."
    ])
    const mac = new LoginChanges('darwin')
    mac.observe([{ id: 'p1', label: 'Personal', email: 'old@example.com', livePaneCount: 2 }])
    expect(mac.observe([{ id: 'p1', label: 'Personal', email: 'new@example.com', livePaneCount: 2 }])[0]).toMatch(
      /To change only one pane, use Switch account\.$/
    )
  })
  it('ignores transient unreadable identities, first fetch and token refreshes', () => {
    const changes = new LoginChanges()
    const next = (email: string | null): string[] =>
      changes.observe([{ id: '@default', label: 'Default login', email, livePaneCount: 2 }])
    expect(next(null)).toEqual([])
    expect(next('a@example.com')).toEqual([])
    expect(next(null)).toEqual([])
    expect(next('a@example.com')).toEqual([])
    expect(next('b@example.com')).toHaveLength(1)
  })
  it('silently baselines unused accounts and removed/re-added profiles', () => {
    const changes = new LoginChanges()
    changes.observe([{ id: 'p1', label: 'Work', email: 'a@example.com', livePaneCount: 0 }])
    expect(changes.observe([{ id: 'p1', label: 'Work', email: 'b@example.com', livePaneCount: 0 }])).toEqual([])
    changes.observe([])
    expect(changes.observe([{ id: 'p1', label: 'Work', email: 'c@example.com', livePaneCount: 3 }])).toEqual([])
  })
})

it('calls a forced profile fetch an identity correction only once', () => {
  const c = new LoginChanges()
  const row = {
    id: 'p1',
    label: 'Work',
    email: 'true@example.com',
    livePaneCount: 1,
    correctionAt: 10,
    correctionFrom: 'stale@example.com'
  }
  c.observe([{ ...row, email: 'stale@example.com', correctionAt: undefined }])
  expect(c.observe([row])).toEqual([
    'Work was re-logged: stale@example.com -> true@example.com (identity correction); 1 panes use this login. To change only one pane, use Switch account.'
  ])
  expect(c.observe([row])).toEqual([])
})

it('records unused-login changes and anonymizes shared legacy identity writes', () => {
  const c = new LoginChanges()
  const a = { id: '@default', label: 'Default login', email: 'a@example.com', livePaneCount: 0, ambiguous: true }
  c.observe([a])
  const events = c.events([{ ...a, email: 'b@example.com' }])
  expect(events).toEqual([
    { summary: 'A login identity changed: a@example.com -> b@example.com; 0 panes use this login.', notice: null }
  ])
})

it('shares the newest refresh result across sibling panes and restores it after restart', () => {
  const a = { ...row('a', 'p1'), accountVerifiedAfter: 10 }
  const b = { ...row('b', 'p1'), accountVerifiedAfter: 20, accountIdentityUnverified: true }
  expect(loginVerificationState([a, b], 'p1')).toEqual({ after: 20, unverified: true })
  expect(loginVerificationState([a, b], null)).toEqual({ after: 0, unverified: false })
  expect(loginVerificationState([b, { ...a, accountVerifiedAfter: 30 }], 'p1')).toEqual({
    after: 30,
    unverified: false
  })
})

it.each([{}, { correctionAt: 111, correctionFrom: 'b@x' }, { unverified: true }, { refreshPending: true }])(
  'keeps the poll baseline authoritative for re-login with refresh state %j',
  (extra) => {
    const changes = new LoginChanges()
    const a = { id: '@default', label: 'Default login', email: 'a@x', livePaneCount: 3 }
    changes.events([a])
    const summary =
      'Default login was re-logged: a@x -> b@x' +
      ('correctionAt' in extra ? ' (identity correction)' : '') +
      '; 3 panes use this login.'
    const b = { ...a, email: 'b@x', ...extra }
    expect(changes.events([b])).toEqual([
      {
        summary,
        notice: summary + ' To change only one pane, use Switch account.'
      }
    ])
    expect(changes.events([b])).toEqual([])
    expect(changes.events([{ ...b, unverified: false, refreshPending: false }])).toEqual([])
  }
)

it('does not replace a first poll baseline with launch-time correction metadata', () => {
  const changes = new LoginChanges()
  expect(
    changes.events([
      { id: 'p1', label: 'Work', email: 'b@x', livePaneCount: 3, correctionAt: 111, correctionFrom: 'a@x' }
    ])
  ).toEqual([])
})
