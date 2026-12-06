import { describe, it, expect } from 'vitest'
import { isAccountListValue, parseAgentProfiles, profilePresetIds, removedProfileIds } from './profiles'

describe('removedProfileIds', () => {
  const roster = (ids: string[]): string =>
    JSON.stringify(ids.map((id) => ({ id, agentId: 'claude', label: id, role: 'orchestrator' })))
  it('returns claude ids present before and gone after', () => {
    expect(removedProfileIds(roster(['a1', 'b2', 'c3']), roster(['b2']))).toEqual(['a1', 'c3'])
  })
  it('empty/no-change cases', () => {
    expect(removedProfileIds(null, roster(['a1']))).toEqual([])
    expect(removedProfileIds(roster(['a1']), roster(['a1']))).toEqual([])
    // A value that is not a list removes nothing (it used to remove every account).
    expect(removedProfileIds(roster(['a1']), null)).toEqual([])
  })
  // The three inputs that purged an account before.
  it.each([
    ['a blanked name', JSON.stringify([{ id: 'a1', agentId: 'claude', label: '', role: 'orchestrator' }])],
    ['a value that is an object', JSON.stringify({ id: 'a1' })],
    ['broken JSON', '[{"id":"a1"']
  ])('removes nothing for %s', (_label, next) => {
    expect(removedProfileIds(roster(['a1']), next)).toEqual([])
  })
  it('still removes exactly the one account whose row is gone', () => {
    expect(removedProfileIds(roster(['a1', 'b2']), JSON.stringify([{ id: 'b2', label: '' }]))).toEqual(['a1'])
  })
  it('reads the previous list as written: a row saved with a blank name and then dropped is removed', () => {
    for (const label of ['', '   ', undefined, 7]) {
      const prev = JSON.stringify([
        { id: 'a1', agentId: 'claude', label, role: 'both' },
        { id: 'b2', agentId: 'claude', label: 'B', role: 'both' }
      ])
      expect(removedProfileIds(prev, roster(['b2']))).toEqual(['a1'])
      expect(removedProfileIds(prev, '[]')).toEqual(['a1', 'b2'])
    }
  })
  it('counts every previous Claude row once per id: agentId absent, blank or claude', () => {
    const prev = JSON.stringify([
      { id: 'a1', label: '' },
      { id: 'b2', agentId: '  ', label: 'B' },
      { id: 'c3', agentId: ' claude ', label: 'C' },
      { id: 'f6', agentId: 'claude', label: 'F' },
      { id: 'f6', agentId: 'claude', label: 'F again' },
      { id: 'd4', agentId: 'codex', label: 'Codex' },
      // A row of another family first does not hide a later Claude row with the same id.
      { id: 'e5', agentId: 'codex', label: 'E codex' },
      { id: 'e5', agentId: 'claude', label: '' },
      // Not rows: skipped, never a reason to remove nothing.
      { id: 'BAD ID', label: 'bad' },
      { label: 'no id' },
      null,
      ['a1'],
      'a1'
    ])
    expect(removedProfileIds(prev, '[]')).toEqual(['a1', 'b2', 'c3', 'f6', 'e5'])
    expect(removedProfileIds('{"id":"a1"}', '[]')).toEqual([])
    expect(removedProfileIds('[{"id":"a1"', '[]')).toEqual([])
  })
})

describe('parseAgentProfiles', () => {
  it('empty/malformed → [] (no chips until a profile is added)', () => {
    expect(parseAgentProfiles(null)).toEqual([])
    expect(parseAgentProfiles('')).toEqual([])
    expect(parseAgentProfiles('not json')).toEqual([])
    expect(parseAgentProfiles('{}')).toEqual([])
  })
  it('keeps valid rows; defaults agentId=claude, role=orchestrator', () => {
    const p = parseAgentProfiles(
      JSON.stringify([
        { id: 'pabc12', label: 'Work Claude' },
        { id: 'pdef34', agentId: 'claude', label: 'Claude Work 2', role: 'both' }
      ])
    )
    expect(p).toEqual([
      { id: 'pabc12', agentId: 'claude', label: 'Work Claude', role: 'orchestrator' },
      { id: 'pdef34', agentId: 'claude', label: 'Claude Work 2', role: 'both' }
    ])
  })
  it('drops rows with no id, no label, or a bad id; dedupes by id', () => {
    const p = parseAgentProfiles(
      JSON.stringify([
        { label: 'no id' },
        { id: 'ok1', label: '' },
        { id: 'BAD ID', label: 'bad id' },
        { id: 'good', label: 'Good' },
        { id: 'good', label: 'dupe' }
      ])
    )
    expect(p.map((x) => x.id)).toEqual(['good'])
    expect(p[0].label).toBe('Good')
  })
  it('renaming the label does NOT change the id/creds dir', () => {
    const a = parseAgentProfiles(JSON.stringify([{ id: 'p1', label: 'Old Name' }]))
    const b = parseAgentProfiles(JSON.stringify([{ id: 'p1', label: 'New Name' }]))
    expect(a[0].id).toBe(b[0].id) // stable id survives a rename
  })
})

describe('profilePresetIds', () => {
  it('derives the orch + worker preset ids from the stable id', () => {
    expect(profilePresetIds({ id: 'p1' })).toEqual({ orch: 'profile-p1-orch', worker: 'profile-p1' })
  })
})

describe('isAccountListValue', () => {
  it('accepts a JSON array of objects that each carry a string id', () => {
    expect(isAccountListValue('[]')).toBe(true)
    expect(isAccountListValue('[{"id":"p1","label":""},{"id":"p2"}]')).toBe(true)
  })
  it.each([null, '', '{', 'null', '{"id":"p1"}', '[1]', '[null]', '[[]]', '[{"label":"x"}]', '[{"id":3}]'])(
    'refuses %j',
    (value) => {
      expect(isAccountListValue(value)).toBe(false)
    }
  )
})
