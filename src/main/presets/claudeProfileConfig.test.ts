import { afterEach, describe, expect, it, vi } from 'vitest'
import { removeTestTree } from '../../testRemoveTree'
import { folderLink, hostMakesFileSymlinks } from '../../testLinks'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  lstatSync,
  readlinkSync,
  realpathSync,
  rmSync,
  existsSync,
  renameSync,
  utimesSync,
  readdirSync
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  prepareClaudeProfile,
  profileLaunchEnv,
  purgeClaudeProfile,
  readClaudeProfileEmail
} from './claudeProfileConfig'

// macOS and Linux share the four settings files by symbolic link. Windows cannot make a file link at the app's own
// rights and shares none of them; claudeProfileConfig.win32.test.ts covers that branch.
const linksFiles = it.skipIf(process.platform === 'win32')

// These cases need a file symbolic link; where this host cannot make one, they are skipped for that reason.
const withFileSymlinks = it.skipIf(!hostMakesFileSymlinks())

const roots: string[] = []
function fixture(): { home: string; baseDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'mc-profile-config-'))
  roots.push(root)
  const home = join(root, 'home')
  const baseDir = join(root, 'mc')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'default@example.com' },
      modelAccessCache: { secretScope: true },
      mcpServers: {},
      projects: { '/repo': { hasTrustDialogAccepted: true } }
    })
  )
  for (const dir of ['projects', 'skills', 'plugins', 'agents', 'commands']) {
    mkdirSync(join(home, '.claude', dir))
    writeFileSync(join(home, '.claude', dir, 'keep'), 'shared bytes')
  }
  for (const file of ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json'])
    writeFileSync(join(home, '.claude', file), 'shared bytes')
  return { home, baseDir }
}
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root)
})

describe('profile launch and config', () => {
  linksFiles('keeps the secure store path and makes only the config private', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    expect(env).toEqual(profileLaunchEnv(f.baseDir, 'p1'))
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(join(f.baseDir, 'profiles/p1'))
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(f.baseDir, 'profiles/p1/config'))
    const config = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, '.claude.json'), 'utf8'))
    expect(config).toEqual({
      hasCompletedOnboarding: true,
      mcpServers: {},
      projects: { '/repo': { hasTrustDialogAccepted: true } }
    })
    for (const entry of [
      'projects',
      'skills',
      'plugins',
      'agents',
      'commands',
      'settings.json',
      'settings.local.json',
      'CLAUDE.md',
      'keybindings.json'
    ])
      expect(readlinkSync(join(env.CLAUDE_CONFIG_DIR, entry))).toBe(join(f.home, '.claude', entry))
  })
  linksFiles('refreshes on every spawn, preserves identity, and never overwrites diverged files', async () => {
    const f = fixture()
    const warn = vi.fn()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'profile@example.com' }, privateCache: 99 }))
    writeFileSync(
      join(f.home, '.claude.json'),
      JSON.stringify({ projects: { '/new': { hasTrustDialogAccepted: true } } })
    )
    const settings = join(env.CLAUDE_CONFIG_DIR, 'settings.json')
    rmSync(settings)
    writeFileSync(settings, 'local divergent')
    await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      oauthAccount: { emailAddress: 'profile@example.com' },
      privateCache: 99,
      projects: { '/new': { hasTrustDialogAccepted: true } }
    })
    expect(readFileSync(settings, 'utf8')).toBe('local divergent')
    expect(warn).toHaveBeenCalled()
  })
  linksFiles('links shared files to their final target when the default file is itself a symlink', async () => {
    const f = fixture()
    const source = join(f.home, '.claude/settings.json')
    const target = join(f.home, 'dotfile-settings.json')
    writeFileSync(target, 'dotfile bytes')
    rmSync(source)
    symlinkSync(target, source)
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    expect(readlinkSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'))).toBe(realpathSync(target))
  })

  it('creates absent shared directories before either profile can create private content', async () => {
    const f = fixture()
    const a = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const b = await prepareClaudeProfile(f.baseDir, 'p2', { home: f.home })
    for (const name of ['rules', 'output-styles', 'hooks', 'file-history']) {
      expect(lstatSync(join(f.home, '.claude', name)).isDirectory()).toBe(true)
      writeFileSync(join(a.CLAUDE_CONFIG_DIR, name, 'new'), 'created from A')
      expect(readFileSync(join(b.CLAUDE_CONFIG_DIR, name, 'new'), 'utf8')).toBe('created from A')
    }
  })

  linksFiles('skips a dangling default dotfile link with an actionable warning', async () => {
    const f = fixture()
    const source = join(f.home, '.claude/settings.json')
    rmSync(source)
    symlinkSync(join(f.home, 'missing-settings'), source)
    const warn = vi.fn()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn })
    expect(existsSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'))).toBe(false)
    expect(lstatSync(source).isSymbolicLink()).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/dangling.*settings.json/i))
  })

  it('makes default session rewind backups visible from a profile and survives purge', async () => {
    const f = fixture()
    const session = '12345678-1234-4321-abcd-123456789abc'
    const relative = join('file-history', session, '0123456789abcdef@v1')
    const source = join(f.home, '.claude', relative)
    mkdirSync(join(source, '..'), { recursive: true })
    writeFileSync(source, 'default session before-edit bytes')
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    expect(realpathSync(join(env.CLAUDE_CONFIG_DIR, relative))).toBe(realpathSync(source))
    expect(readFileSync(join(env.CLAUDE_CONFIG_DIR, relative), 'utf8')).toBe('default session before-edit bytes')
    purgeClaudeProfile(f.baseDir, 'p1')
    expect(readFileSync(source, 'utf8')).toBe('default session before-edit bytes')
  })

  it('reclaims a 31-second-old empty CLI lock and logs recovery', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    mkdirSync(file + '.lock')
    const old = new Date(Date.now() - 31000)
    utimesSync(file + '.lock', old, old)
    const warn = vi.fn()
    await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn, lockTimeoutMs: 60 })
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/reclaimed.*lock/i))
    expect(existsSync(file + '.lock')).toBe(false)
    expect(JSON.parse(readFileSync(file, 'utf8')).hasCompletedOnboarding).toBe(true)
  })

  it('never removes a lock refreshed by a live holder during the wait', async () => {
    vi.useFakeTimers()
    const f = fixture()
    try {
      const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
      const lock = join(env.CLAUDE_CONFIG_DIR, '.claude.json.lock')
      mkdirSync(lock)
      const old = new Date(Date.now() - 29000)
      utimesSync(lock, old, old)
      const inode = lstatSync(lock).ino
      const warn = vi.fn()
      const pending = expect(
        prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn, lockTimeoutMs: 2000 })
      ).rejects.toThrow(/Another Claude process is writing/)
      await vi.advanceTimersByTimeAsync(500)
      const refreshed = new Date()
      utimesSync(lock, refreshed, refreshed)
      const refreshedMtime = lstatSync(lock).mtimeMs
      await vi.advanceTimersByTimeAsync(1500)
      await pending
      expect(lstatSync(lock).ino).toBe(inode)
      expect(lstatSync(lock).mtimeMs).toBe(refreshedMtime)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reclaims only once even if another abandoned lock appears before the acquire retry', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const lock = join(env.CLAUDE_CONFIG_DIR, '.claude.json.lock')
    const old = new Date(Date.now() - 31000)
    mkdirSync(lock)
    utimesSync(lock, old, old)
    const warn = vi.fn(() => {
      // A different writer acquires after Vibechemy removed the first stale lock.
      mkdirSync(lock)
      utimesSync(lock, old, old)
    })
    await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn, lockTimeoutMs: 60 })).rejects.toThrow(
      /Another Claude process is writing/
    )
    expect(warn).toHaveBeenCalledTimes(1)
    expect(lstatSync(lock).isDirectory()).toBe(true)
  })

  it.each(['fresh', 'symlink', 'nonempty'] as const)('never removes a %s lock', async (kind) => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    const lock = file + '.lock'
    const before = readFileSync(file)
    if (kind === 'symlink') folderLink(f.home, lock)
    else {
      mkdirSync(lock)
      const stamp = new Date(Date.now() - (kind === 'nonempty' ? 31000 : 5000))
      if (kind === 'nonempty') writeFileSync(join(lock, 'keep'), 'not a CLI lock')
      utimesSync(lock, stamp, stamp)
    }
    const inode = lstatSync(lock).ino
    const warn = vi.fn()
    await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, warn, lockTimeoutMs: 100 })).rejects.toThrow(
      /Another Claude process is writing/
    )
    expect(lstatSync(lock).ino).toBe(inode)
    expect(readFileSync(file)).toEqual(before)
    expect(warn).not.toHaveBeenCalled()
  })

  it('waits for the CLI lock and merges the update written before its release', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    mkdirSync(file + '.lock')
    const pending = prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    setTimeout(() => {
      writeFileSync(
        file + '.tmp',
        JSON.stringify({ oauthAccount: { emailAddress: 'concurrent@example.com' }, cliCounter: 42 })
      )
      renameSync(file + '.tmp', file)
      rmSync(file + '.lock', { recursive: true })
    }, 40)
    await pending
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      oauthAccount: { emailAddress: 'concurrent@example.com' },
      cliCounter: 42
    })
  })
  it.each(['profile', 'default'] as const)(
    'gives the exact malformed %s JSON remedy without changing the file',
    async (scope) => {
      const f = fixture()
      const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
      const file = scope === 'profile' ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(f.home, '.claude.json')
      writeFileSync(file, '{broken')
      const entries = readdirSync(join(file, '..')).sort()
      const reason =
        `${file} is not valid JSON. Fix it, or move it aside — Claude rebuilds it and re-fetches this profile's identity on its next request.` +
        (scope === 'default' ? ' This affects every profile and every default pane.' : '')
      const expected = `Claude profile "Work Claude" (p1) could not be prepared: ${reason}`
      for (let i = 0; i < 2; i++) {
        await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, label: 'Work Claude' })).rejects.toThrow(
          new Error(expected)
        )
      }
      expect(readFileSync(file, 'utf8')).toBe('{broken')
      expect(readdirSync(join(file, '..')).sort()).toEqual(entries)
    }
  )

  it('gives one lock-busy hint with the config path and the crash recovery wait', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    mkdirSync(file + '.lock')
    const expected = `Claude profile "Work Claude" (p1) could not be prepared: Another Claude process is writing ${file}. Retry in a moment; a lock left by a crashed process clears itself after about 30 seconds.`
    await expect(
      prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, label: 'Work Claude', lockTimeoutMs: 30 })
    ).rejects.toThrow(new Error(expected))
    expect(lstatSync(file + '.lock').isDirectory()).toBe(true)
  })

  withFileSymlinks('refuses malformed config, symlink config and lock timeout without overwriting', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    writeFileSync(file, 'broken')
    await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })).rejects.toThrow()
    expect(readFileSync(file, 'utf8')).toBe('broken')
    rmSync(file)
    symlinkSync(join(f.home, '.claude.json'), file)
    await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })).rejects.toThrow(/symlink/)
    rmSync(file)
    writeFileSync(file, '{}')
    mkdirSync(file + '.lock')
    await expect(prepareClaudeProfile(f.baseDir, 'p1', { home: f.home, lockTimeoutMs: 30 })).rejects.toThrow(/lock/)
    expect(readFileSync(file, 'utf8')).toBe('{}')
  })
})

describe('profile purge data-loss boundary', () => {
  it('unlinks shared directories and files leaving every target byte-identical', async () => {
    const f = fixture()
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    const before = readFileSync(join(f.home, '.claude.json'))
    purgeClaudeProfile(f.baseDir, 'p1')
    expect(existsSync(env.CLAUDE_SECURESTORAGE_CONFIG_DIR)).toBe(false)
    expect(readFileSync(join(f.home, '.claude.json'))).toEqual(before)
    for (const entry of [
      'projects/keep',
      'skills/keep',
      'plugins/keep',
      'agents/keep',
      'commands/keep',
      'settings.json',
      'settings.local.json',
      'CLAUDE.md',
      'keybindings.json'
    ])
      expect(readFileSync(join(f.home, '.claude', entry), 'utf8')).toBe('shared bytes')
  })
  it.each(['..', '../home', '', '/tmp'])('rejects invalid purge ID %j', (id) => {
    const f = fixture()
    expect(() => purgeClaudeProfile(f.baseDir, id)).toThrow(/profile id/)
  })
  it.each(['base', 'profiles', 'p1'])('refuses a symlinked %s directory', (part) => {
    const f = fixture()
    mkdirSync(f.baseDir)
    if (part === 'base') {
      rmSync(f.baseDir, { recursive: true })
      folderLink(f.home, f.baseDir)
    } else if (part === 'profiles') folderLink(f.home, join(f.baseDir, 'profiles'))
    else {
      mkdirSync(join(f.baseDir, 'profiles'))
      folderLink(f.home, join(f.baseDir, 'profiles/p1'))
    }
    expect(() => purgeClaudeProfile(f.baseDir, 'p1')).toThrow(/symlink/)
    expect(lstatSync(join(f.home, '.claude')).isDirectory()).toBe(true)
  })
})

describe('profile identity read', () => {
  withFileSymlinks('reads only its own identity and never seeds during a status lookup', async () => {
    const f = fixture()
    expect(readClaudeProfileEmail(f.baseDir, 'p1')).toBeNull()
    expect(existsSync(join(f.baseDir, 'profiles'))).toBe(false)
    const env = await prepareClaudeProfile(f.baseDir, 'p1', { home: f.home })
    expect(readClaudeProfileEmail(f.baseDir, 'p1')).toBeNull()
    const file = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'actual@example.com' } }))
    expect(readClaudeProfileEmail(f.baseDir, 'p1')).toBe('actual@example.com')
    expect(readClaudeProfileEmail(f.baseDir, 'p2')).toBeNull()
    rmSync(file)
    symlinkSync(join(f.home, '.claude.json'), file)
    expect(readClaudeProfileEmail(f.baseDir, 'p1')).toBeNull()
  })
})
