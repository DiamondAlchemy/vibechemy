import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeTestTree } from '../../testRemoveTree'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  lstatSync,
  symlinkSync,
  linkSync,
  unlinkSync,
  readdirSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { prepareClaudeProfile, profileLaunchEnv } from './claudeProfileConfig'
import { diagnoseFailure } from '@shared/sessions/spawnFailure'

const fault = vi.hoisted(() => ({ file: '', kind: '', offset: 0, unreadable: '', permissionCode: 'EACCES' }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const paths = new Map<number, string>()
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === fault.unreadable) {
        fault.unreadable = ''
        throw Object.assign(new Error(`${fault.permissionCode}: injected unreadable file`), {
          code: fault.permissionCode
        })
      }
      return fs.readFileSync(...args)
    },
    writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
      if (fault.kind === 'ENOSPC' && String(args[0]).startsWith(fault.file + '.vc-')) {
        fs.writeFileSync(args[0], '{partial', { mode: 0o600, flag: 'wx' })
        throw new Error('ENOSPC: no space left on device, write')
      }
      return fs.writeFileSync(...args)
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args)
      paths.set(fd, String(args[0]))
      return fd
    },
    fsyncSync: (fd: number) => {
      fs.fsyncSync(fd)
      if (fault.kind === 'slow-fsync' && paths.get(fd)?.startsWith(fault.file + '.vc-')) fault.offset = 6000
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      fs.renameSync(...args)
      // Abrupt interruption after config commit but before final sidecar publication.
      if (fault.kind === 'crash' && String(args[1]) === fault.file)
        throw new Error('injected crash after config rename')
    }
  }
})

const roots: string[] = []
afterEach(() => {
  Object.assign(fault, { file: '', kind: '', offset: 0, unreadable: '', permissionCode: 'EACCES' })
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) removeTestTree(root)
})

interface Config {
  mcpServers: Record<string, unknown>
  projects: Record<string, unknown>
}
interface Fixture {
  root: string
  home: string
  base: string
  file: string
  sidecar: string
  defaults: string
  warn: ReturnType<typeof vi.fn>
  prepare: () => Promise<Record<string, string>>
  read: () => Config
  set: (value: unknown) => void
  snapshots: (readonly [string, Buffer])[]
}
async function fixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'mc-recovery-'))
  roots.push(root)
  const home = join(root, 'home'),
    base = join(root, 'mc')
  mkdirSync(join(home, '.claude'), { recursive: true })
  const shared = join(home, '.claude', 'settings.json')
  writeFileSync(shared, '{"model":"fixture"}')
  const defaults = join(home, '.claude.json')
  const servers = { orphan: { command: 'old' }, tracked: { command: 'kept' } }
  writeFileSync(defaults, JSON.stringify({ mcpServers: servers }))
  const env = profileLaunchEnv(base, 'p1')
  const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
  const sidecar = join(env.CLAUDE_CONFIG_DIR, '.vc-shared-provenance.json')
  const warn = vi.fn()
  const prepare = (): Promise<Record<string, string>> => prepareClaudeProfile(base, 'p1', { home, warn })
  await prepare()
  writeFileSync(defaults, JSON.stringify({ mcpServers: { tracked: servers.tracked } }))
  const read = (): Config => JSON.parse(readFileSync(file, 'utf8'))
  const set = (value: unknown): void => writeFileSync(file, JSON.stringify(value))
  const snapshots = [defaults, shared].map((path) => [path, readFileSync(path)] as const)
  return { root, home, base, file, sidecar, warn, prepare, read, set, defaults, snapshots }
}

async function recover(f: Fixture, label: string): Promise<void> {
  const outcomes: string[] = []
  for (let i = 0; i < 2; i++) {
    try {
      await f.prepare()
      outcomes.push('OK')
    } catch (error) {
      outcomes.push((error as Error).message.replaceAll(f.root, '<scratch>'))
    }
  }
  console.log(`${label}: ${JSON.stringify(outcomes)}; warnings=${f.warn.mock.calls.length}`)
  expect(outcomes).toEqual(['OK', 'OK'])
  expect(f.warn).toHaveBeenCalledTimes(1)
  expect(f.warn.mock.calls[0][0]).toContain(f.sidecar)
  expect(f.read().mcpServers).toHaveProperty('orphan') // No provenance must never guess this deletion.
  for (const [path, bytes] of f.snapshots) expect(readFileSync(path)).toEqual(bytes)
  expect(lstatSync(f.sidecar).isFile()).toBe(true)
  expect(lstatSync(f.sidecar).nlink).toBe(1)
  expect(lstatSync(f.sidecar).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(f.sidecar, 'utf8')).pending).toBeUndefined()
  writeFileSync(f.defaults, '{}')
  await f.prepare() // Fresh provenance now authorizes the next removal.
  expect(f.read().mcpServers).not.toHaveProperty('tracked')
  expect(f.read().mcpServers).toHaveProperty('orphan')
  expect(f.warn).toHaveBeenCalledTimes(1)
  console.log(`${label}: shared_bytes_unchanged=true no_guessed_removal=true next_removal_propagated=true`)
}

describe('damaged provenance recovery', () => {
  for (const kind of ['malformed', 'empty', 'extra-key', 'future-version', 'non-hex', 'symlink', 'hardlink', 'directory']) {
    // Successful recovery checks POSIX permissions. The directory refusal runs on Windows too.
    it.skipIf(process.platform === 'win32' && kind !== 'directory')(`recovers ${kind} safely, or gives the directory remedy`, async () => {
      const f = await fixture()
      const raw = readFileSync(f.sidecar, 'utf8')
      const parsed = JSON.parse(raw)
      const target = join(f.home, 'shared-target')
      writeFileSync(target, raw)
      if (kind === 'malformed') writeFileSync(f.sidecar, '{broken')
      if (kind === 'empty') writeFileSync(f.sidecar, '')
      if (kind === 'extra-key') writeFileSync(f.sidecar, JSON.stringify({ ...parsed, extra: true }))
      if (kind === 'future-version') writeFileSync(f.sidecar, JSON.stringify({ ...parsed, version: 2 }))
      if (kind === 'non-hex') {
        parsed.copied.mcpServers.orphan = 'z'.repeat(64)
        writeFileSync(f.sidecar, JSON.stringify(parsed))
      }
      if (['symlink', 'hardlink', 'directory'].includes(kind)) {
        unlinkSync(f.sidecar)
        if (kind === 'symlink') symlinkSync(target, f.sidecar)
        if (kind === 'hardlink') linkSync(target, f.sidecar)
        if (kind === 'directory') mkdirSync(f.sidecar)
      }
      if (kind === 'directory') {
        const before = readFileSync(f.file)
        const errors: string[] = []
        for (let i = 0; i < 2; i++) {
          try {
            await f.prepare()
          } catch (e) {
            errors.push((e as Error).message)
          }
        }
        console.log(
          `directory: ${JSON.stringify(errors.map((e) => e.replaceAll(f.root, '<scratch>')))}; warnings=${f.warn.mock.calls.length}`
        )
        expect(errors).toHaveLength(2)
        for (const error of errors) {
          expect(error).toMatch(/^Claude profile "p1" could not be prepared:/)
          expect(error).toContain(f.sidecar)
          expect(error).toMatch(/Move or delete (?:that|the) directory/)
          const diagnosis = diagnoseFailure(error, { ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 })
          expect(diagnosis.kind).toBe('profile-config')
          expect(diagnosis.message).not.toMatch(/pty/i)
        }
        expect(readFileSync(f.file)).toEqual(before)
        expect(lstatSync(f.sidecar).isDirectory()).toBe(true)
        expect(f.warn).not.toHaveBeenCalled()
        for (const [path, bytes] of f.snapshots) expect(readFileSync(path)).toEqual(bytes)
        return
      }
      await recover(f, kind)
      expect(readFileSync(target, 'utf8')).toBe(raw)
      const archives = readdirSync(dirname(f.sidecar)).filter((name) => name.includes('.invalid-'))
      expect(archives).toHaveLength(['symlink', 'hardlink'].includes(kind) ? 0 : 1)
    })
  }

  // Checks POSIX file permission bits.
  it.skipIf(process.platform === 'win32').each(['ENOSPC', 'slow-fsync', 'crash'])('recovers %s plus a subsequent CLI tracked-config write', async (kind) => {
    const f = await fixture()
    // Force a config write after publishing the pending journal.
    writeFileSync(f.defaults, JSON.stringify({ mcpServers: { tracked: { command: 'updated' } } }))
    fault.file = f.file
    fault.kind = kind
    const now = Date.now.bind(Date)
    vi.spyOn(Date, 'now').mockImplementation(() => now() + fault.offset)
    let trigger = ''
    try {
      await f.prepare()
    } catch (e) {
      trigger = (e as Error).message
    }
    console.log(`${kind} trigger: ${trigger.replaceAll(f.root, '<scratch>')}`)
    expect(trigger).toMatch(kind === 'ENOSPC' ? /ENOSPC/ : kind === 'slow-fsync' ? /custody lost/ : /injected crash/)
    expect(JSON.parse(readFileSync(f.sidecar, 'utf8')).pending).toBeDefined()
    fault.kind = ''
    fault.offset = 0
    const value = f.read()
    value.mcpServers.orphan = { command: 'old' }
    value.projects = { '/new-worktree': { allowedTools: ['Read'], lastCost: 42 } }
    f.set(value)
    f.snapshots[0] = [f.defaults, readFileSync(f.defaults)]
    await recover(f, kind)
    expect(f.read().projects['/new-worktree']).toEqual(value.projects['/new-worktree'])
    expect(readdirSync(dirname(f.file)).some((name) => name.endsWith('.tmp'))).toBe(false)
  })

  it.each([
    ['profile', 'EACCES'],
    ['profile', 'EPERM'],
    ['default', 'EACCES'],
    ['default', 'EPERM']
  ] as const)('keeps %s config permission advice for %s', async (scope, code) => {
    const f = await fixture()
    fault.unreadable = scope === 'profile' ? f.file : f.defaults
    fault.permissionCode = code
    await expect(f.prepare()).rejects.toThrow(
      new Error(
        `Claude profile "p1" could not be prepared: ${code}: injected unreadable file. Check the profile configuration path and permissions, then retry.`
      )
    )
  })

  // Checks POSIX file permission bits.
  it.skipIf(process.platform === 'win32')('recovers an unreadable sidecar without guessing removals', async () => {
    const f = await fixture()
    fault.unreadable = f.sidecar
    await recover(f, 'unreadable')
  })

  it('prunes only regular single-link archives and warns once while preserving matching special entries', async () => {
    const f = await fixture()
    const target = join(f.home, 'archive-target')
    writeFileSync(target, 'untouched')
    const symlink = f.sidecar + '.invalid-1'
    symlinkSync(target, symlink)
    const hardlink = f.sidecar + '.invalid-3'
    linkSync(target, hardlink)
    const preserved = [symlink, hardlink]
    if (process.platform !== 'win32') {
      const fifo = f.sidecar + '.invalid-4'
      execFileSync('mkfifo', [fifo])
      preserved.push(fifo)
    }
    const directory = f.sidecar + '.invalid-2'
    mkdirSync(directory)
    writeFileSync(join(directory, 'keep'), 'untouched')
    preserved.push(directory)
    const inodes = preserved.map((path) => lstatSync(path).ino)
    for (let i = 0; i < 5; i++) {
      writeFileSync(f.sidecar, JSON.stringify({ round: i }))
      fault.unreadable = f.sidecar
      await f.prepare()
      fault.unreadable = ''
      await f.prepare()
    }
    expect(f.warn).toHaveBeenCalledTimes(5)
    for (const [warning] of f.warn.mock.calls) {
      expect(warning).toContain('Left linked or non-regular archive entries untouched:')
      for (const path of preserved) expect(warning).toContain(path)
    }
    expect(preserved.map((path) => lstatSync(path).ino)).toEqual(inodes)
    expect(lstatSync(target).nlink).toBe(2)
    const archives = readdirSync(dirname(f.sidecar)).filter((name) => {
      const entry = lstatSync(join(dirname(f.sidecar), name))
      return name.includes('.invalid-') && entry.isFile() && entry.nlink === 1
    })
    expect(archives).toHaveLength(3)
    expect(
      archives.map((name) => JSON.parse(readFileSync(join(dirname(f.sidecar), name), 'utf8')).round).sort()
    ).toEqual([2, 3, 4])
    expect(readFileSync(target, 'utf8')).toBe('untouched')
    expect(readFileSync(join(directory, 'keep'), 'utf8')).toBe('untouched')
  })

  // Checks POSIX file permission bits.
  it.skipIf(process.platform === 'win32').each(['missing', 'directory'])('unlinks a sidecar symlink to a %s target without traversing it', async (kind) => {
    const f = await fixture()
    const target = join(f.home, 'target')
    if (kind === 'directory') {
      mkdirSync(target)
      writeFileSync(join(target, 'keep'), 'untouched')
    }
    unlinkSync(f.sidecar)
    symlinkSync(target, f.sidecar)
    await recover(f, `symlink-${kind}`)
    if (kind === 'directory') expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('untouched')
  })
})
