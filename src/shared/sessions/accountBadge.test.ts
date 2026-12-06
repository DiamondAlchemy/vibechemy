import { describe, it, expect } from 'vitest'
import {
  parseClaudeAccountEmail,
  shouldCaptureAccount,
  accountShortLabel,
  isClaudeFamilyPresetId,
  profileSlugFromPresetId,
  paneAccountBadge
} from './accountBadge'

describe('parseClaudeAccountEmail', () => {
  it('extracts oauthAccount.emailAddress', () => {
    const raw = JSON.stringify({
      numStartups: 42,
      oauthAccount: { accountUuid: 'u-1', emailAddress: 'person@example.com', organizationUuid: 'o-1' }
    })
    expect(parseClaudeAccountEmail(raw)).toBe('person@example.com')
  })
  it('trims whitespace', () => {
    expect(parseClaudeAccountEmail(JSON.stringify({ oauthAccount: { emailAddress: '  a@b.c  ' } }))).toBe('a@b.c')
  })
  it('null on missing field / wrong type / empty / malformed JSON', () => {
    expect(parseClaudeAccountEmail(JSON.stringify({}))).toBeNull()
    expect(parseClaudeAccountEmail(JSON.stringify({ oauthAccount: {} }))).toBeNull()
    expect(parseClaudeAccountEmail(JSON.stringify({ oauthAccount: { emailAddress: 7 } }))).toBeNull()
    expect(parseClaudeAccountEmail(JSON.stringify({ oauthAccount: { emailAddress: '' } }))).toBeNull()
    expect(parseClaudeAccountEmail('not json {')).toBeNull()
    expect(parseClaudeAccountEmail('')).toBeNull()
  })
})

describe('shouldCaptureAccount', () => {
  it('true for claude-CLI presets with a plain env', () => {
    expect(shouldCaptureAccount('claude')).toBe(true)
    expect(shouldCaptureAccount('claude', {})).toBe(true)
    expect(shouldCaptureAccount('/usr/local/bin/claude', { FOO: '1' })).toBe(true)
  })
  it('false for non-claude CLIs', () => {
    expect(shouldCaptureAccount('codex')).toBe(false)
    expect(shouldCaptureAccount('opencode', {})).toBe(false)
    expect(shouldCaptureAccount('sleep')).toBe(false)
  })
  it('false when the env redirects credentials (profile presets)', () => {
    expect(shouldCaptureAccount('claude', { CLAUDE_SECURESTORAGE_CONFIG_DIR: '/x/profiles/p1' })).toBe(false)
    expect(shouldCaptureAccount('claude', { CLAUDE_CONFIG_DIR: '/x/profiles/p1' })).toBe(false)
  })
})

describe('accountShortLabel', () => {
  it('uses the email localpart', () => {
    expect(accountShortLabel('bob@example.com')).toBe('bob')
  })
  it('truncates long localparts to ~10 chars with an ellipsis', () => {
    expect(accountShortLabel('workspace-user@example.test')).toBe('workspace…')
    expect(accountShortLabel('workspace-user@example.test').length).toBe(10)
  })
  it('passes short profile labels through untouched', () => {
    expect(accountShortLabel('Work')).toBe('Work')
  })
  it('never returns empty for a weird identity', () => {
    expect(accountShortLabel('@domain.com')).toBe('@domain.c…')
  })
})

describe('isClaudeFamilyPresetId', () => {
  it('matches the claude seeds and profile presets', () => {
    for (const id of [
      'claude-opus',
      'claude-fable',
      'orchestrator',
      'orchestrator-fable',
      'profile-p1',
      'profile-p1-orch'
    ]) {
      expect(isClaudeFamilyPresetId(id)).toBe(true)
    }
  })
  it('rejects other agents', () => {
    for (const id of ['codex', 'orchestrator-codex', 'shell', 'opencode-glm', 'custom-x']) {
      expect(isClaudeFamilyPresetId(id)).toBe(false)
    }
  })
})

describe('profileSlugFromPresetId', () => {
  it('strips the prefix and the -orch suffix', () => {
    expect(profileSlugFromPresetId('profile-p123')).toBe('p123')
    expect(profileSlugFromPresetId('profile-p123-orch')).toBe('p123')
  })
})

describe('paneAccountBadge', () => {
  it('null for non-Claude panes', () => {
    expect(paneAccountBadge({ presetId: 'codex', accountEmail: 'a@b.c' })).toBeNull()
  })
  it('profile panes show verified identity and retain the roster label', () => {
    const b = paneAccountBadge({
      presetId: 'profile-p1-orch',
      profileLabel: "Personal's Claude",
      profileEmail: 'actual@example.com',
      currentEmail: 'someone-else@x.com'
    })
    expect(b).toEqual({
      label: "Personal's Claude · actual",
      full: "Personal's Claude · actual@example.com",
      kind: 'profile',
      stale: false
    })
  })
  it('profile pane with a deleted roster row falls back to the slug', () => {
    const b = paneAccountBadge({ presetId: 'profile-p9' })
    expect(b?.full).toBe('p9 · identity unknown')
    expect(b?.label).toBe('p9 · unknown')
  })
  it('default-credential pane shows the spawn-captured localpart', () => {
    const b = paneAccountBadge({ presetId: 'orchestrator-fable', accountEmail: 'bob@example.com' })
    expect(b).toEqual({ label: 'bob', full: 'bob@example.com', kind: 'default', stale: false })
  })
  it('no badge when nothing was captured (pre-badge rows) — never guesses', () => {
    expect(paneAccountBadge({ presetId: 'claude-opus' })).toBeNull()
    expect(paneAccountBadge({ presetId: 'claude-opus', accountEmail: '  ' })).toBeNull()
  })
  it('stale only when BOTH identities are known and differ', () => {
    const base = { presetId: 'orchestrator', accountEmail: 'bob@example.com' }
    expect(paneAccountBadge({ ...base, currentEmail: 'bob@example.com' })?.stale).toBe(false)
    expect(paneAccountBadge({ ...base, currentEmail: 'alice@example.com' })?.stale).toBe(true)
    expect(paneAccountBadge({ ...base, currentEmail: null })?.stale).toBe(false)
    expect(paneAccountBadge({ ...base })?.stale).toBe(false)
  })
})

it('sign-in worker pane uses its recorded profile even though it has a default preset', () => {
  expect(
    paneAccountBadge({
      presetId: 'claude-opus',
      accountProfileId: 'p1',
      profileLabel: 'Work',
      profileEmail: 'real@example.com'
    })?.full
  ).toBe('Work · real@example.com')
})

it('shows a profile label and last known email while refresh is pending', () => {
  expect(
    paneAccountBadge({
      presetId: 'claude-opus',
      accountProfileId: 'p1',
      profileLabel: 'Work',
      profileEmail: 'stale@example.com',
      verifying: true
    })?.label
  ).toBe('Work · stale · refresh pending')
  expect(paneAccountBadge({ presetId: 'claude-opus', accountEmail: 'old@example.com', verifying: true })?.label).toBe(
    'old · refresh pending'
  )
})

it('annotates the last known email as unverified without a permanent verification spinner', () => {
  expect(
    paneAccountBadge({
      presetId: 'profile-p1',
      profileLabel: 'Work',
      profileEmail: 'stale@example.com',
      unverified: true
    })
  ).toMatchObject({ label: 'Work · stale · unverified' })
  expect(
    paneAccountBadge({
      presetId: 'claude-opus',
      accountEmail: 'stale@example.com',
      currentEmail: 'stale@example.com',
      unverified: true
    })
  ).toMatchObject({ label: 'stale · unverified', full: expect.stringContaining('unverified') })
})

it('keeps the last known email visible with pending or unverified markers', () => {
  const row = { presetId: 'profile-p1', profileLabel: 'Work', profileEmail: 'known@example.com' }
  expect(paneAccountBadge({ ...row, verifying: true, refreshPending: true })).toMatchObject({
    label: 'Work · known · refresh pending'
  })
  expect(paneAccountBadge({ ...row, unverified: true })).toMatchObject({ label: 'Work · known · unverified' })
  expect(
    paneAccountBadge({ presetId: 'claude-opus', currentEmail: 'known@example.com', refreshPending: true })
  ).toMatchObject({ label: 'known · refresh pending' })
})
