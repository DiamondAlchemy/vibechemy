import { describe, expect, it } from 'vitest'
import { applySandboxToArgs, presetRequestsFullAccess } from './sandbox'

describe('presetRequestsFullAccess', () => {
  it.each([
    ['codex', ['--dangerously-bypass-approvals-and-sandbox']],
    ['codex', ['-s', 'danger-full-access']],
    ['codex', ['--sandbox=danger-full-access']],
    ['cursor-agent', ['-f']],
    ['cursor-agent', ['--force']],
    ['cursor-agent', ['--yolo']],
    ['claude', ['--dangerously-skip-permissions']],
    ['grok', ['--always-approve']],
    ['opencode', ['--auto']],
    ['kimi', ['-y']],
    ['kimi', ['--yolo']],
    ['kimi', ['--auto']]
  ])('detects %s full-access argv %j', (command, args) => {
    expect(presetRequestsFullAccess(command, args)).toBe(true)
  })

  it.each([
    ['codex', ['-s', 'workspace-write']],
    ['cursor-agent', ['--sandbox', 'enabled']],
    ['claude', ['--permission-mode', 'manual']],
    ['grok', ['--permission-mode', 'plan']],
    ['opencode', ['--auto=false']],
    ['kimi', ['--plan']],
    ['custom-agent', ['--yolo']]
  ])('does not promote %s safe argv %j to full', (command, args) => {
    expect(presetRequestsFullAccess(command, args)).toBe(false)
  })
})

describe('applySandboxToArgs', () => {
  it('maps codex levels and strips conflicting sandbox flags', () => {
    expect(
      applySandboxToArgs(
        'codex',
        ['--sandbox=danger-full-access', '--dangerously-bypass-approvals-and-sandbox', '--search'],
        'read-only'
      )
    ).toEqual({ args: ['--search', '-s', 'read-only'], applied: true })
    expect(applySandboxToArgs('codex', ['-s', 'read-only'], 'workspace-write')).toEqual({
      args: ['-s', 'workspace-write'],
      applied: true
    })
    expect(applySandboxToArgs('codex', ['-s', 'read-only', '--search'], 'full')).toEqual({
      args: ['--search'],
      applied: true
    })
    expect(applySandboxToArgs('codex', ['-s', 'danger-full-access', '--search'], 'full')).toEqual({
      args: ['--search', '-s', 'danger-full-access'],
      applied: true
    })
  })

  it('maps cursor-agent to its enabled sandbox or force mode', () => {
    expect(applySandboxToArgs('cursor-agent', ['--force', '--sandbox=disabled'], 'read-only')).toEqual({
      args: ['--sandbox', 'enabled'],
      applied: true
    })
    expect(applySandboxToArgs('cursor-agent', ['--yolo'], 'workspace-write')).toEqual({
      args: ['--sandbox', 'enabled'],
      applied: true
    })
    expect(applySandboxToArgs('cursor-agent', ['--sandbox', 'enabled'], 'full')).toEqual({
      args: ['--force'],
      applied: true
    })
  })

  it('maps claude to manual deny-write, gated default, or full approval', () => {
    expect(
      applySandboxToArgs(
        'claude',
        ['--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions', '--model', 'opus'],
        'read-only'
      )
    ).toEqual({
      args: ['--model', 'opus', '--permission-mode', 'manual', '--disallowedTools', 'Write,Edit'],
      applied: true
    })
    expect(
      applySandboxToArgs('claude', ['--disallowedTools=Write,Edit', '--permission-mode=manual'], 'workspace-write')
    ).toEqual({ args: [], applied: true })
    expect(applySandboxToArgs('claude', ['--permission-mode', 'manual'], 'full')).toEqual({
      args: ['--dangerously-skip-permissions'],
      applied: true
    })
  })

  it('maps grok to plan, gated default, or always-approve', () => {
    expect(applySandboxToArgs('grok', ['--always-approve=true', '--sandbox', 'unrestricted'], 'read-only')).toEqual({
      args: ['--permission-mode', 'plan'],
      applied: true
    })
    expect(applySandboxToArgs('grok', ['--permission-mode=plan'], 'workspace-write')).toEqual({
      args: [],
      applied: true
    })
    expect(applySandboxToArgs('grok', ['--permission-mode', 'plan'], 'full')).toEqual({
      args: ['--always-approve'],
      applied: true
    })
  })

  it('keeps OpenCode gated for read-only without claiming confinement', () => {
    const readOnly = applySandboxToArgs('opencode', ['-m', 'provider/model', '--auto=true'], 'read-only')
    expect(readOnly.args).toEqual(['-m', 'provider/model'])
    expect(readOnly.applied).toBe(false)
    expect(readOnly.note).toContain('read-only cannot be enforced')

    expect(applySandboxToArgs('opencode', ['--auto'], 'workspace-write')).toEqual({
      args: [],
      applied: true
    })
    expect(applySandboxToArgs('opencode', [], 'full')).toEqual({ args: ['--auto'], applied: true })
  })

  it('keeps Kimi gated for read-only without claiming confinement', () => {
    const readOnly = applySandboxToArgs('kimi', ['--yolo', '--auto', '--plan'], 'read-only')
    expect(readOnly.args).toEqual(['--plan'])
    expect(readOnly.applied).toBe(false)
    expect(readOnly.note).toContain('read-only cannot be enforced')

    expect(applySandboxToArgs('kimi', ['-y', '--plan'], 'workspace-write')).toEqual({
      args: ['--plan'],
      applied: true
    })
    expect(applySandboxToArgs('kimi', ['--plan'], 'full')).toEqual({ args: ['--yolo'], applied: true })
  })

  it('leaves unknown commands unchanged and explains that no policy was applied', () => {
    expect(applySandboxToArgs('/opt/custom-agent', ['--flag'], 'workspace-write')).toEqual({
      args: ['--flag'],
      applied: false,
      note: '/opt/custom-agent: sandbox level "workspace-write" is unsupported for this command'
    })
  })
})
