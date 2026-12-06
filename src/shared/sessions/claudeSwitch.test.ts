import { hasClaudeSignedOutFooter } from './claudeSwitch'
import { describe, expect, it } from 'vitest'
import { claudeConversationArgs, switchPresetId, withoutAccountEnv, recoverClaudeLaunchArgs } from './claudeSwitch'

const sid = 'ab222222-2222-4222-8222-222222222222'
describe('Claude account relaunch plan', () => {
  it('preserves worker model and permissions while replacing conversation selectors', () => {
    expect(
      claudeConversationArgs(
        ['--model', 'sonnet', '--permission-mode', 'plan', '--continue', '--session-id=old'],
        sid,
        true
      )
    ).toEqual(['--model', 'sonnet', '--permission-mode', 'plan', '--resume', sid])
  })
  it('keeps the orchestrator MCP, briefing and lead model verbatim', () => {
    const role = ['--model', 'fable', '--mcp-config', '/tmp/mcp config.json', '--append-system-prompt', 'Lead briefing']
    expect(claudeConversationArgs([...role, '--resume', 'old', '--fork-session'], sid, true)).toEqual([
      ...role,
      '--resume',
      sid
    ])
  })
  it('opens the picker when evidence is missing; never picks the latest cwd conversation', () => {
    expect(claudeConversationArgs(['-c', '-r', 'old', '--model', 'opus'], null, true)).toEqual([
      '--model',
      'opus',
      '--resume'
    ])
  })
  it('allocates an explicit UUID only for fresh sessions (CLI forbids session-id + resume without a fork)', () => {
    expect(claudeConversationArgs(['--model', 'opus'], sid, false)).toEqual(['--model', 'opus', '--session-id', sid])
  })
  it('decouples the role preset from the account, including orchestrator-only account rosters', () => {
    expect(switchPresetId('profile-p1', false)).toBe('claude-opus')
    expect(switchPresetId('profile-p1-orch', true)).toBe('orchestrator')
    expect(switchPresetId('orchestrator-fable', true)).toBe('orchestrator-fable')
    expect(switchPresetId('claude-fable', false)).toBe('claude-fable')
  })
  it('removes both source account selectors without changing other launch environment', () => {
    expect(
      withoutAccountEnv({ CLAUDE_CONFIG_DIR: '/old/config', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/old', TERM: 'xterm' })
    ).toEqual({ TERM: 'xterm' })
  })
  it('recovers legacy launch arguments from tmux, including shell-quoted multiline briefings and model overrides', () => {
    const command =
      "env CLAUDE_CONFIG_DIR=/profile/config claude --model sonnet --mcp-config '/tmp/mcp config' --append-system-prompt 'Lead\nDon'\\''t repeat'"
    expect(recoverClaudeLaunchArgs(JSON.stringify(command))).toEqual([
      '--model',
      'sonnet',
      '--mcp-config',
      '/tmp/mcp config',
      '--append-system-prompt',
      "Lead\nDon't repeat"
    ])
  })
  it.each(['"claude --model $(other)"', '"echo other; claude"', '"codex --model opus"', '"claude \'broken"'])(
    'refuses ambiguous legacy shell commands: %s',
    (command) => {
      expect(recoverClaudeLaunchArgs(command)).toBeNull()
    }
  )
  it.each([false, true])('recovers a cwd-guarded legacy rollback (tmux-serialized: %s)', (serialized) => {
    const command = "cd -- '/tmp/Operator'\\''s 日本語' && exec env MODE=test claude --model sonnet --resume old"
    expect(recoverClaudeLaunchArgs(serialized ? JSON.stringify(command) : command)).toEqual(['--model', 'sonnet'])
  })
  it.each([
    'cd -- relative && claude',
    'cd /tmp && claude',
    'cd -- /tmp; claude',
    'cd -- /tmp || claude',
    'cd -- /tmp && cd -- /other && claude',
    'cd -- /tmp && claude; other',
    'cd -- $(other) && claude',
    'cd -- /tmp && claude --model $(other)'
  ])('still refuses custom shell logic around a cwd guard: %s', (command) => {
    expect(recoverClaudeLaunchArgs(command)).toBeNull()
  })
})

it('recognizes the observed CLI footer above the input box, not a user message', () => {
  const footer = '     Not logged in · Run /login\n────────────────\n❯ \n────────────────\n  ⏵⏵ bypass permissions on\n'
  expect(hasClaudeSignedOutFooter(footer)).toBe(true)
  expect(hasClaudeSignedOutFooter('❯ ' + footer.trimStart())).toBe(false)
  expect(hasClaudeSignedOutFooter('Not logged in · Run /login\nconversation\nmore history\n❯ ready\nstatus')).toBe(
    false
  )
})

it('decodes tmux dollar escapes while preserving literal shell quoting and rejecting expansion', () => {
  expect(recoverClaudeLaunchArgs('"claude --model opus --append-system-prompt \'use \\$HOME\'"')).toEqual([
    '--model',
    'opus',
    '--append-system-prompt',
    'use $HOME'
  ])
  expect(recoverClaudeLaunchArgs('"claude --model \\$(other)"')).toBeNull()
})
