import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeTestTree } from '../../testRemoveTree'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  lstatSync,
  symlinkSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { prepareClaudeProfile, profileLaunchEnv } from './claudeProfileConfig'

const fault = vi.hoisted(() => ({ loseLock: '', failRename: '', skipRenames: 0 }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    mkdirSync: (...args: Parameters<typeof fs.mkdirSync>) => {
      const result = fs.mkdirSync(...args)
      if (String(args[0]) === fault.loseLock) {
        fault.loseLock = ''
        fs.rmdirSync(args[0])
      }
      return result
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      if (String(args[1]) === fault.failRename) {
        if (fault.skipRenames-- <= 0) {
          fault.failRename = ''
          throw new Error('injected publish failure')
        }
      }
      return fs.renameSync(...args)
    }
  }
})

const roots: string[] = []
interface Scope {
  mcpServers: Record<string, unknown>
  [key: string]: unknown
}
interface Config extends Scope {
  projects: Record<string, Scope>
}
async function fixture(defaults: Record<string, unknown> = {}): Promise<{
  home: string
  base: string
  file: string
  sidecar: string
  prepare: () => Promise<Record<string, string>>
  setDefault: (v: Record<string, unknown>) => void
  setProfile: (v: Record<string, unknown>) => void
  read: () => Config
}> {
  const root = mkdtempSync(join(tmpdir(), 'mc-provenance-'))
  roots.push(root)
  const home = join(root, 'home'),
    base = join(root, 'mc')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const setDefault = (v: Record<string, unknown>): void => writeFileSync(join(home, '.claude.json'), JSON.stringify(v))
  setDefault(defaults)
  const env = profileLaunchEnv(base, 'p1')
  const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
  const prepare = (): Promise<Record<string, string>> => prepareClaudeProfile(base, 'p1', { home })
  await prepare()
  return {
    home,
    base,
    file,
    sidecar: join(env.CLAUDE_CONFIG_DIR, '.vc-shared-provenance.json'),
    prepare,
    setDefault,
    setProfile: (v) => writeFileSync(file, JSON.stringify(v)),
    read: () => JSON.parse(readFileSync(file, 'utf8'))
  }
}
afterEach(() => {
  Object.assign(fault, { loseLock: '', failRename: '', skipRenames: 0 })
  for (const root of roots.splice(0)) removeTestTree(root)
})

const lists = [
  'allowedTools',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'enabledMcpServers',
  'disabledMcpServers',
  'mcpContextUris'
]
const approvals = [
  'hasTrustDialogAccepted',
  'hasClaudeMdExternalIncludesApproved',
  'hasClaudeMdExternalIncludesWarningShown'
]

describe('inherited config revocation', () => {
  it.each(['global', 'project'])(
    'removes an unchanged inherited %s MCP server; preserves local names and edits',
    async (scope) => {
      const servers = { removed: { command: 'default' }, edited: { command: 'default' } }
      const f = await fixture(
        scope === 'global' ? { mcpServers: servers } : { projects: { '/repo': { mcpServers: servers } } }
      )
      const v = f.read(),
        record = scope === 'global' ? v : v.projects['/repo']
      record.mcpServers.edited = { command: 'profile edit' }
      record.mcpServers.local = { command: 'profile addition' }
      f.setProfile(v)
      f.setDefault({})
      await f.prepare()
      const result = scope === 'global' ? f.read() : f.read().projects['/repo']
      expect(result.mcpServers).toEqual({ edited: { command: 'profile edit' }, local: { command: 'profile addition' } })
    }
  )
  it.each(lists)('removes copied %s items while keeping profile additions and edits', async (key) => {
    const f = await fixture({ projects: { '/repo': { [key]: ['inherited', 'edited'] } } })
    const v = f.read()
    v.projects['/repo'][key] = ['inherited', 'changed', 'local']
    f.setProfile(v)
    f.setDefault({ projects: { '/repo': { [key]: [] } } })
    await f.prepare()
    expect(f.read().projects['/repo'][key]).toEqual(['changed', 'local'])
  })
  it.each(approvals)('revokes copied %s, preserves a profile override, and handles removed projects', async (key) => {
    const f = await fixture({
      projects: { '/repo': { [key]: true }, '/edited': { [key]: false }, '/removed': { [key]: true } }
    })
    const v = f.read()
    v.projects['/edited'][key] = true
    v.projects['/removed'].lastCost = 4
    f.setProfile(v)
    f.setDefault({ projects: { '/repo': { [key]: false }, '/edited': { [key]: false } } })
    await f.prepare()
    expect(f.read().projects).toEqual({
      '/repo': { [key]: false },
      '/edited': { [key]: true },
      '/removed': { lastCost: 4 }
    })
  })
  it.each([
    ['enabledMcpjsonServers', 'disabledMcpjsonServers'],
    ['enabledMcpServers', 'disabledMcpServers']
  ])('moves an inherited server from %s to %s without retaining both', async (enabled, disabled) => {
    const f = await fixture({ projects: { '/repo': { [enabled]: ['j'], [disabled]: [] } } })
    f.setDefault({ projects: { '/repo': { [enabled]: [], [disabled]: ['j'] } } })
    await f.prepare()
    expect(f.read().projects['/repo']).toEqual({ [enabled]: [], [disabled]: ['j'] })
  })
  it('does not guess deletions for an existing profile without provenance', async () => {
    const f = await fixture({
      mcpServers: { inherited: { command: 'server' } },
      projects: { '/repo': { allowedTools: ['Bash'], hasTrustDialogAccepted: true } }
    })
    rmSync(f.sidecar, { force: true })
    f.setDefault({ projects: { '/repo': { hasTrustDialogAccepted: false } } })
    await f.prepare()
    expect(f.read().mcpServers).toHaveProperty('inherited')
    expect(f.read().projects['/repo']).toEqual({ allowedTools: ['Bash'], hasTrustDialogAccepted: true })
    expect(existsSync(f.sidecar)).toBe(true)
  })
  // Checks POSIX file permission bits.
  it.skipIf(process.platform === 'win32')('stores names and SHA-256 hashes only in a private 0600 sidecar', async () => {
    const f = await fixture({
      mcpServers: { server: { command: 'synthetic-command', env: { PLACEHOLDER: 'synthetic-value' } } },
      projects: { '/repo': { allowedTools: ['synthetic-rule'], hasTrustDialogAccepted: true } }
    })
    const raw = readFileSync(f.sidecar, 'utf8')
    for (const value of ['synthetic-command', 'synthetic-value', 'PLACEHOLDER', 'synthetic-rule'])
      expect(raw.includes(value)).toBe(false)
    expect(raw).toMatch(/[a-f0-9]{64}/)
    expect(lstatSync(f.sidecar).mode & 0o777).toBe(0o600)
  })
  it('replaces a linked provenance name without touching its target or profile config', async () => {
    const f = await fixture({})
    const target = join(f.home, 'outside')
    writeFileSync(target, '{}')
    rmSync(f.sidecar, { force: true })
    symlinkSync(target, f.sidecar)
    const before = readFileSync(f.file)
    await f.prepare()
    expect(readFileSync(target, 'utf8')).toBe('{}')
    expect(readFileSync(f.file)).toEqual(before)
  })
  it.each(['before-config', 'after-config'])(
    'recovers a failed %s publication before applying a later removal',
    async (phase) => {
      const f = await fixture({ mcpServers: { inherited: { command: 'old' } } })
      f.setDefault({ mcpServers: { inherited: { command: 'new' } } })
      fault.failRename = phase === 'before-config' ? f.file : f.sidecar
      fault.skipRenames = phase === 'after-config' ? 1 : 0
      await expect(f.prepare()).rejects.toThrow('injected publish failure')
      f.setDefault({})
      await f.prepare()
      expect(f.read().mcpServers).toEqual({})
      expect(JSON.parse(readFileSync(f.sidecar, 'utf8')).pending).toBeUndefined()
    }
  )
  it('does not confuse reordered MCP object keys with a profile edit', async () => {
    const f = await fixture({ mcpServers: { inherited: { command: 'server', args: ['arg'] } } })
    const v = f.read()
    v.mcpServers.inherited = { args: ['arg'], command: 'server' }
    f.setProfile(v)
    f.setDefault({})
    await f.prepare()
    expect(f.read().mcpServers).toEqual({})
  })
  it('recovers an interrupted config publication despite unrelated CLI account/cache writes', async () => {
    const f = await fixture({ mcpServers: { inherited: { command: 'old' } } })
    f.setDefault({ mcpServers: { inherited: { command: 'new' } } })
    fault.failRename = f.sidecar
    fault.skipRenames = 1
    await expect(f.prepare()).rejects.toThrow('injected publish failure')
    const v = f.read()
    v.privateCounter = 42
    f.setProfile(v)
    f.setDefault({})
    await f.prepare()
    expect(f.read()).toMatchObject({ mcpServers: {}, privateCounter: 42 })
  })
  it('recovers ambiguous journals without deleting a subsequent profile edit', async () => {
    const f = await fixture({ mcpServers: { inherited: { command: 'old' } } })
    f.setDefault({ mcpServers: { inherited: { command: 'new' } } })
    fault.failRename = f.sidecar
    fault.skipRenames = 1
    await expect(f.prepare()).rejects.toThrow('injected publish failure')
    const v = f.read()
    v.mcpServers.inherited = { command: 'profile edit' }
    f.setProfile(v)
    const before = readFileSync(f.file)
    f.setDefault({})
    await f.prepare()
    expect(readFileSync(f.file)).toEqual(before)
    expect(JSON.parse(readFileSync(f.sidecar, 'utf8')).pending).toBeUndefined()
  })
  it.each(['malformed', 'future'])(
    'recovers a %s sidecar without echoing it or guessing removal authority',
    async (kind) => {
      const f = await fixture({ mcpServers: { inherited: { command: 'server' } } })
      writeFileSync(f.sidecar, kind === 'malformed' ? '{broken' : JSON.stringify({ version: 2, copied: {} }))
      const before = readFileSync(f.file)
      f.setDefault({})
      await f.prepare()
      expect(readFileSync(f.file)).toEqual(before)
    }
  )
  it('serializes concurrent preparations with one consistent sidecar', async () => {
    const f = await fixture({ mcpServers: { inherited: { command: 'server' } } })
    const v = f.read()
    v.mcpServers.local = { command: 'local' }
    f.setProfile(v)
    f.setDefault({})
    await Promise.all([f.prepare(), f.prepare(), f.prepare()])
    expect(f.read().mcpServers).toEqual({ local: { command: 'local' } })
    expect(JSON.parse(readFileSync(f.sidecar, 'utf8'))).toEqual({
      version: 1,
      copied: { mcpServers: {}, projects: {} }
    })
  })

  it('normalizes a lost lock immediately after acquisition to custody lost', async () => {
    const f = await fixture({})
    fault.loseLock = f.file + '.lock'
    await expect(f.prepare()).rejects.toThrow(`Claude profile config lock custody lost: ${f.file}.lock`)
  })
})
