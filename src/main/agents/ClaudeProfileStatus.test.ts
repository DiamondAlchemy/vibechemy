import type { ExecFileException, execFile as nodeExecFile } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { createClaudeProfileStatusReader, PROFILE_KEYCHAIN_TIMEOUT_MS } from './ClaudeProfileStatus'

type ExecFile = typeof nodeExecFile
type ExecCallback = (error: ExecFileException | null, stdout: string, stderr: string) => void

describe('ClaudeProfileStatusReader', () => {
  it('detects presence without reading the credential when the opt-in is off', async () => {
    const execFile = vi.fn((_file, _args, _options, callback: ExecCallback) => callback(null, 'metadata', ''))
    const reader = createClaudeProfileStatusReader(execFile as unknown as ExecFile)

    await expect(reader.read('Claude Code-credentials-test', false)).resolves.toEqual({
      state: 'signed-in',
      subscriptionType: null
    })
    expect(execFile).toHaveBeenCalledWith(
      'security',
      ['find-generic-password', '-s', 'Claude Code-credentials-test'],
      { timeout: PROFILE_KEYCHAIN_TIMEOUT_MS, encoding: 'utf8', windowsHide: true },
      expect.any(Function)
    )
    expect(execFile.mock.calls.some(([, args]) => (args as string[]).includes('-w'))).toBe(false)
  })

  it('reads the display tier only when the opt-in is on', async () => {
    const execFile = vi.fn((_file, args: string[], _options, callback: ExecCallback) => {
      const stdout = args.includes('-w')
        ? JSON.stringify({ claudeAiOauth: { accessToken: 'secret', subscriptionType: 'pro' } })
        : 'metadata'
      callback(null, stdout, '')
    })
    const reader = createClaudeProfileStatusReader(execFile as unknown as ExecFile)

    await expect(reader.read('Claude Code-credentials-test', true)).resolves.toEqual({
      state: 'signed-in',
      subscriptionType: 'pro'
    })
    expect(execFile).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent presence checks for the same service', async () => {
    let complete: ExecCallback = () => {
      throw new Error('exec callback was not captured')
    }
    const execFile = vi.fn((_file, _args, _options, callback: ExecCallback) => {
      complete = callback
    })
    const reader = createClaudeProfileStatusReader(execFile as unknown as ExecFile)

    const first = reader.read('Claude Code-credentials-test', false)
    const second = reader.read('Claude Code-credentials-test', false)
    expect(execFile).toHaveBeenCalledTimes(1)

    complete(null, 'metadata', '')
    await expect(Promise.all([first, second])).resolves.toEqual([
      { state: 'signed-in', subscriptionType: null },
      { state: 'signed-in', subscriptionType: null }
    ])
  })
})
