import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, symlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { presetsFromProfiles, profileCredsDir } from './profilePresets'

const base = mkdtempSync(`${tmpdir()}/mc-prof-`)
const opts = { mcpConfigPath: '/tmp/mcp.json', baseDir: base }

describe('profile credential path authority', () => {
  it.each(['../escaped', 'nested/path', '', '..', 'a\\b'])('refuses raw profile id %j before writing', (id) => {
    const root = mkdtempSync(`${tmpdir()}/mc-profile-id-`)
    expect(() => profileCredsDir(root, id)).toThrow(/profile id/)
    expect(existsSync(join(root, 'profiles'))).toBe(false)
    expect(existsSync(join(root, 'escaped'))).toBe(false)
  })

  it.each(['profiles', 'profile'])('refuses a symlinked %s credential directory', (kind) => {
    const root = mkdtempSync(`${tmpdir()}/mc-profile-link-`)
    const outside = join(root, 'outside')
    mkdirSync(outside)
    if (kind === 'profiles') symlinkSync(outside, join(root, 'profiles'))
    else {
      mkdirSync(join(root, 'profiles'))
      symlinkSync(outside, join(root, 'profiles', 'p1'))
    }
    expect(() => profileCredsDir(root, 'p1')).toThrow(/symlink/)
    expect(existsSync(join(outside, 'p1'))).toBe(false)
  })
})

describe('presetsFromProfiles', () => {
  it('orchestrator-only profile → one orch preset with isolated CLAUDE creds env', () => {
    const ps = presetsFromProfiles([{ id: 'p1', agentId: 'claude', label: 'Work Claude', role: 'orchestrator' }], opts)
    expect(ps).toHaveLength(1)
    const orch = ps[0]
    expect(orch.id).toBe('profile-p1-orch')
    expect(orch.name).toBe('Work Claude')
    expect(orch.isOrchestrator).toBe(true)
    expect(orch.args).toContain('--mcp-config')
    // Both identity config and secure storage are isolated; shared links are prepared lazily.
    expect(orch.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toContain(join('profiles', 'p1'))
    expect(orch.env.CLAUDE_CONFIG_DIR).toBe(join(base, 'profiles/p1/config'))
    expect(orch.claudeProfileId).toBe('p1')
    expect(existsSync(orch.env.CLAUDE_CONFIG_DIR)).toBe(false)
  })
  it('role "both" → orch + worker sharing the same isolated creds dir', () => {
    const ps = presetsFromProfiles([{ id: 'p2', agentId: 'claude', label: 'Work 2', role: 'both' }], opts)
    expect(ps.map((p) => p.id)).toEqual(['profile-p2-orch', 'profile-p2'])
    const worker = ps.find((p) => p.id === 'profile-p2')!
    expect(worker.isOrchestrator).toBeFalsy()
    expect(worker.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(ps[0].env.CLAUDE_SECURESTORAGE_CONFIG_DIR)
  })
  it('role decides the model: lead=Fable, worker=Opus by default (one chip per account)', () => {
    const ps = presetsFromProfiles([{ id: 'p4', agentId: 'claude', label: 'X', role: 'both' }], opts)
    const orch = ps.find((p) => p.id === 'profile-p4-orch')!
    expect(orch.args.slice(0, 2)).toEqual(['--model', 'claude-fable-5'])
    expect(orch.args).toContain('--mcp-config')
    expect(ps.find((p) => p.id === 'profile-p4')!.args).toEqual(['--model', 'opus'])
  })
  it('the Settings role→model mapping overrides the defaults (survives model renames)', () => {
    const ps = presetsFromProfiles([{ id: 'p5', agentId: 'claude', label: 'X', role: 'both' }], {
      ...opts,
      leadModel: 'claude-successor-6',
      workerModel: 'sonnet'
    })
    expect(ps.find((p) => p.id === 'profile-p5-orch')!.args.slice(0, 2)).toEqual(['--model', 'claude-successor-6'])
    expect(ps.find((p) => p.id === 'profile-p5')!.args).toEqual(['--model', 'sonnet'])
  })
  it('a legacy stored per-profile model is IGNORED — role decides (Personal=Fable lead / Opus worker)', () => {
    // A legacy account-level model must not override the configured worker model.
    const ps = presetsFromProfiles(
      [{ id: 'p3', agentId: 'claude', label: 'Personal', role: 'both', model: 'claude-fable-5' } as never],
      opts
    )
    expect(ps.find((p) => p.id === 'profile-p3-orch')!.args.slice(0, 2)).toEqual(['--model', 'claude-fable-5']) // lead default
    expect(ps.find((p) => p.id === 'profile-p3')!.args).toEqual(['--model', 'opus']) // worker default, NOT fable
  })
  it('skips unknown agentIds (reserved for later verticals)', () => {
    expect(presetsFromProfiles([{ id: 'g1', agentId: 'grok', label: 'G', role: 'orchestrator' }], opts)).toEqual([])
  })
})
