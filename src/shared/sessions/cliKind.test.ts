import { describe, it, expect } from 'vitest'
import { hasCliComposer, isClaudeCli } from './cliKind'

describe('isClaudeCli', () => {
  it('matches plain and flagged claude commands', () => {
    expect(isClaudeCli('claude')).toBe(true)
    expect(isClaudeCli('claude --mcp-config /x/mc.json --model opus')).toBe(true)
  })
  it('matches absolute paths to the claude binary', () => {
    expect(isClaudeCli('/opt/homebrew/bin/claude --model opus')).toBe(true)
  })
  it('rejects other CLIs, including ones mentioning claude in args', () => {
    expect(isClaudeCli('codex --full-auto')).toBe(false)
    expect(isClaudeCli('opencode run')).toBe(false)
    expect(isClaudeCli('gemini')).toBe(false)
    expect(isClaudeCli('echo claude')).toBe(false)
    expect(isClaudeCli('')).toBe(false)
  })
})

describe('hasCliComposer', () => {
  it.each(['claude', '/bin/claude --model opus'])('requires a Claude composer for %s', (command) => {
    expect(hasCliComposer(command, 'Claude Code ready')).toBe(false)
    expect(hasCliComposer(command, 'banner says ❯ but is still booting')).toBe(false)
    expect(hasCliComposer(command, 'banner\n❯ ')).toBe(true)
    expect(hasCliComposer(command, 'banner\n│ > ')).toBe(true)
  })
  it.each(['codex', '/usr/bin/codex'])('requires a Codex composer for %s', (command) => {
    expect(hasCliComposer(command, 'banner\n❯ ')).toBe(false)
    expect(hasCliComposer(command, 'banner\n  › ')).toBe(true)
  })
  it('leaves other CLI readiness best-effort', () => {
    expect(hasCliComposer('opencode', '')).toBe(true)
    expect(hasCliComposer('sh', '$ ')).toBe(true)
  })
})
