import { describe, expect, it } from 'vitest'
import { claudeProfileFailure, isClaudeProfileFailure } from './claudeProfileFailure'

describe('profile preparation error boundary', () => {
  it.each([
    ['ENOSPC: no space left on device, write', 'Free disk space and retry.'],
    ['Claude profile config lock custody lost: /scratch/lock', 'Retry after the other config writer finishes.'],
    ['Unknown Claude profile', 'Select an existing Claude profile in Settings → Agents and retry.'],
    ['Invalid profile id', 'Select an existing Claude profile in Settings → Agents and retry.'],
    ['Claude profile requires the Claude CLI', 'Choose a Claude CLI preset and retry.'],
    [
      'EACCES: permission denied, mkdir /scratch/profile',
      'Check the profile configuration path and permissions, then retry.'
    ]
  ])('wraps %s with profile context and an action', (reason, action) => {
    const error = claudeProfileFailure('p1', new Error(reason))
    expect(error.message).toBe(`Claude profile "p1" could not be prepared: ${reason}. ${action}`)
    expect(isClaudeProfileFailure(error.message)).toBe(true)
    expect(claudeProfileFailure('p1', error)).toBe(error)
  })
  it.each(['Work Claude', 'A "quoted" label'])('uses roster label %s plus id and stays idempotent', (label) => {
    const error = claudeProfileFailure('p1', new Error('ENOSPC: write'), label)
    expect(error.message).toBe(
      `Claude profile ${JSON.stringify(label)} (p1) could not be prepared: ENOSPC: write. Free disk space and retry.`
    )
    expect(isClaudeProfileFailure(error.message)).toBe(true)
    expect(claudeProfileFailure('p1', error)).toBe(error)
  })
  it('keeps the directory remedy and wraps string exceptions', () => {
    const reason = 'Provenance path is a directory: /scratch/sidecar. Move or delete that directory and retry.'
    expect(claudeProfileFailure('p1', reason).message).toBe(`Claude profile "p1" could not be prepared: ${reason}`)
  })
})
