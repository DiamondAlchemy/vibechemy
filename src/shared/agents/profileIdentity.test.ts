import { describe, expect, it } from 'vitest'
import { sameAccountLabels } from './profileIdentity'

describe('same-account detection', () => {
  it('compares normalized verified emails with profiles and default, never labels or unknowns', () => {
    const rows = [
      { id: 'default', label: 'Default Claude', email: 'Person@Example.com' },
      { id: 'p1', label: 'Work', email: ' person@example.com ' },
      { id: 'p2', label: 'Private', email: 'person@example.com' },
      { id: 'p3', label: 'Work', email: null },
      { id: 'p4', label: 'Work', email: 'different@example.com' }
    ]
    expect(sameAccountLabels('p1', rows)).toEqual(['Default Claude', 'Private'])
    expect(sameAccountLabels('p3', rows)).toEqual([])
    expect(sameAccountLabels('p4', rows)).toEqual([])
    expect(sameAccountLabels('missing', rows)).toEqual([])
  })
})
