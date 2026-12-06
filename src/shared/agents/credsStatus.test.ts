import { describe, it, expect } from 'vitest'
import { claudeCredsStatus, claudeSubscriptionType } from './credsStatus'

describe('claudeCredsStatus', () => {
  it('maps a present item to signed-in', () => {
    expect(claudeCredsStatus({ exitCode: 0, error: false })).toEqual({
      state: 'signed-in',
      subscriptionType: null
    })
  })

  it('maps exit 44 to signed-out', () => {
    expect(claudeCredsStatus({ exitCode: 44, error: true })).toEqual({
      state: 'signed-out',
      subscriptionType: null
    })
  })

  it('maps errors and timeouts to unknown', () => {
    expect(claudeCredsStatus({ exitCode: 1, error: true }).state).toBe('unknown')
    expect(claudeCredsStatus({ exitCode: null, error: true }).state).toBe('unknown')
  })
})

describe('claudeSubscriptionType', () => {
  it('extracts only the display tier and tolerates invalid input', () => {
    const raw = JSON.stringify({ claudeAiOauth: { accessToken: 'secret', subscriptionType: 'max' } })
    expect(claudeSubscriptionType(raw)).toBe('max')
    expect(claudeSubscriptionType(null)).toBeNull()
    expect(claudeSubscriptionType('not json')).toBeNull()
  })
})
