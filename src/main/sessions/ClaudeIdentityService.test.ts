import { describe, expect, it, vi } from 'vitest'
import { readFileSync, statSync } from 'node:fs'
import { claudeLoginConfigFile } from '../presets/claudeProfileConfig'
import { ClaudeIdentityService } from './ClaudeIdentityService'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) }
})

describe('identity reads for a roster id on Windows', () => {
  it.each(['con', 'nul', 'aux', 'com1', 'lpt9'])(
    'makes no file call under the reserved name %s and reads no identity',
    async (id) => {
      const service = new ClaudeIdentityService((profileId) =>
        claudeLoginConfigFile('/scratch-base', '/scratch-home', profileId, 'win32')
      )
      vi.mocked(statSync).mockClear()
      vi.mocked(readFileSync).mockClear()
      expect(service.current(id)).toMatchObject({ email: null })
      await expect(service.refresh(id)).rejects.toThrow(/reserved Windows device name/)
      for (const call of [...vi.mocked(statSync).mock.calls, ...vi.mocked(readFileSync).mock.calls])
        expect(String(call[0])).not.toContain(id)
    }
  )
})
