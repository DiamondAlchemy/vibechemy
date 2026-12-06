/**
 * The Windows branch of the profile seam. Every case injects platform 'win32', so it runs on the Mac (where
 * Node makes an ordinary symbolic link for type 'junction') and for real on a Windows host, where the links
 * are junctions. Cleanup never removes a folder that holds a link with a recursive remove: links go first.
 * A case that replaces a spy's behaviour puts the real call back in its own finally.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { removeTestTree } from '../../testRemoveTree'
import {
  claudeLoginConfigFile,
  claudeProfileSignIn,
  claudeProjectKey,
  prepareClaudeProfile,
  profileLaunchEnv,
  purgeClaudeProfile,
  trustClaudeFolder
} from './claudeProfileConfig'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    chmodSync: vi.fn(actual.chmodSync),
    linkSync: vi.fn(actual.linkSync),
    lstatSync: vi.fn(actual.lstatSync),
    openSync: vi.fn(actual.openSync),
    readdirSync: vi.fn(actual.readdirSync),
    readFileSync: vi.fn(actual.readFileSync),
    readSync: vi.fn(actual.readSync),
    rmdirSync: vi.fn(actual.rmdirSync),
    rmSync: vi.fn(actual.rmSync),
    statSync: vi.fn(actual.statSync),
    symlinkSync: vi.fn(actual.symlinkSync),
    unlinkSync: vi.fn(actual.unlinkSync),
    writeFileSync: vi.fn(actual.writeFileSync)
  }
})
const actual = await vi.importActual<typeof import('node:fs')>('node:fs')

const W = 'win32' as const
const DIRECTORIES = [
  'projects',
  'skills',
  'plugins',
  'agents',
  'commands',
  'rules',
  'output-styles',
  'hooks',
  'file-history'
]
const FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json']
const SPIES = [
  chmodSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
]
const errno = (code: string): Error => Object.assign(new Error(`${code}: injected`), { code })

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTestTree(root)
  for (const fn of SPIES) vi.mocked(fn).mockClear()
})

const ABSENT = Symbol('absent')
function fixture(settings: unknown = { theme: 'dark', skipDangerousModePermissionPrompt: true, model: 'opus' }): {
  home: string
  base: string
  config: string
  store: string
} {
  const root = mkdtempSync(join(tmpdir(), 'mc-profile-win32-'))
  roots.push(root)
  const home = join(root, 'home')
  const base = join(root, 'mc')
  mkdirSync(join(home, '.claude'), { recursive: true })
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: { emailAddress: 'default@example.com' },
      theme: 'dark',
      projects: { 'C:/work/repo': { hasTrustDialogAccepted: true } }
    })
  )
  // Only projects, skills and plugins exist in the default folder.
  for (const dir of ['projects', 'skills', 'plugins']) {
    mkdirSync(join(home, '.claude', dir))
    writeFileSync(join(home, '.claude', dir, 'keep'), 'shared bytes')
  }
  if (settings !== ABSENT)
    writeFileSync(
      join(home, '.claude', 'settings.json'),
      typeof settings === 'string' ? settings : JSON.stringify(settings)
    )
  const env = profileLaunchEnv(base, 'p1')
  return { home, base, config: env.CLAUDE_CONFIG_DIR, store: env.CLAUDE_SECURESTORAGE_CONFIG_DIR }
}

/** Bytes and mtime of every file under the default folder and of .claude.json, so a test can prove none was written. */
function defaultSnapshot(home: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string): void => {
    for (const name of actual.readdirSync(dir)) {
      const path = join(dir, name)
      const entry = actual.lstatSync(path)
      if (entry.isDirectory()) walk(path)
      else out[path] = `${actual.readFileSync(path, 'utf8')}@${entry.mtimeMs}`
    }
  }
  walk(join(home, '.claude'))
  const file = join(home, '.claude.json')
  out[file] = `${actual.readFileSync(file, 'utf8')}@${actual.lstatSync(file).mtimeMs}`
  return out
}

/** The temp names the seed and the atomic writer leave behind, if any. */
const temporaries = (dir: string): string[] => actual.readdirSync(dir).filter((n) => /\.vc-[0-9a-f-]{36}\.tmp$/.test(n))

describe('the nine shared folders on Windows', () => {
  it('links each of the nine as a junction, creates the absent default folders and links no file', async () => {
    const f = fixture()
    // All four files present in the default folder: still none is linked or copied whole.
    for (const name of FILES.filter((n) => n !== 'settings.json'))
      writeFileSync(join(f.home, '.claude', name), 'default bytes')
    const before = defaultSnapshot(f.home)
    const env = await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(env).toEqual(profileLaunchEnv(f.base, 'p1'))
    expect(vi.mocked(symlinkSync).mock.calls).toEqual(
      DIRECTORIES.map((name) => [join(f.home, '.claude', name), join(f.config, name), 'junction'])
    )
    for (const name of DIRECTORIES) {
      expect(lstatSync(join(f.home, '.claude', name)).isDirectory()).toBe(true)
      expect(lstatSync(join(f.config, name)).isSymbolicLink()).toBe(true)
      expect(readlinkSync(join(f.config, name))).toBe(join(f.home, '.claude', name))
    }
    for (const name of FILES.filter((n) => n !== 'settings.json')) expect(existsSync(join(f.config, name))).toBe(false)
    expect(lstatSync(join(f.config, 'settings.json')).isSymbolicLink()).toBe(false)
    // The default side only gained the six empty folders; no default file changed.
    expect(defaultSnapshot(f.home)).toEqual(before)
    // The allow-list merge is the Mac one: onboarding done, the folder trust carried, the identity private.
    const config = JSON.parse(readFileSync(join(f.config, '.claude.json'), 'utf8'))
    expect(config).toMatchObject({
      hasCompletedOnboarding: true,
      theme: 'dark',
      projects: { 'C:/work/repo': { hasTrustDialogAccepted: true } }
    })
    expect(config.oauthAccount).toBeUndefined()
    expect(temporaries(f.config)).toEqual([])
  })

  it('writes the account config with the Windows branch of the atomic writer', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const temps = vi.mocked(openSync).mock.calls.filter(([path]) => /\.vc-[0-9a-f-]+\.tmp$/.test(String(path)))
    expect(temps.length).toBeGreaterThan(0)
    // Windows flushes through a writable handle; a read-only one fails the fsync there.
    for (const [, flags] of temps) expect(flags).toBe('r+')
  })

  it('reads and writes the default folder through a junction', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(readFileSync(join(f.config, 'projects', 'keep'), 'utf8')).toBe('shared bytes')
    mkdirSync(join(f.config, 'projects', 'C--work-repo'))
    writeFileSync(join(f.config, 'projects', 'C--work-repo', 'session.jsonl'), 'transcript')
    expect(readFileSync(join(f.home, '.claude', 'projects', 'C--work-repo', 'session.jsonl'), 'utf8')).toBe(
      'transcript'
    )
  })

  it('refreshes the merge on every launch and keeps the account identity', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const file = join(f.config, '.claude.json')
    writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'profile@example.com' }, privateCache: 99 }))
    writeFileSync(
      join(f.home, '.claude.json'),
      JSON.stringify({ projects: { 'C:/new': { hasTrustDialogAccepted: true } } })
    )
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      oauthAccount: { emailAddress: 'profile@example.com' },
      privateCache: 99,
      projects: { 'C:/new': { hasTrustDialogAccepted: true } }
    })
  })

  it('is silent on the next launch and makes no new link', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    vi.mocked(symlinkSync).mockClear()
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(symlinkSync).not.toHaveBeenCalled()
    expect(warn).not.toHaveBeenCalled()
  })

  it('counts a junction to the same folder spelled with another case or other separators as shared', async () => {
    const f = fixture()
    mkdirSync(f.config, { recursive: true })
    const projects = join(f.home, '.claude', 'projects')
    const skills = join(f.home, '.claude', 'skills')
    // On Windows Node stores a junction target with backslashes; on the Mac the link keeps the text as given.
    const otherSeparators = process.platform === 'win32' ? skills.replaceAll('\\', '/') : skills.replaceAll('/', '\\')
    symlinkSync(projects.toUpperCase(), join(f.config, 'projects'), 'junction')
    symlinkSync(otherSeparators, join(f.config, 'skills'), 'junction')
    const stored = [readlinkSync(join(f.config, 'projects')), readlinkSync(join(f.config, 'skills'))]
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(warn).not.toHaveBeenCalled()
    expect([readlinkSync(join(f.config, 'projects')), readlinkSync(join(f.config, 'skills'))]).toEqual(stored)
  })

  it('keeps a real folder or a junction to another folder at a shared name and says so', async () => {
    const f = fixture()
    mkdirSync(join(f.config, 'plugins'), { recursive: true })
    writeFileSync(join(f.config, 'plugins', 'private'), 'profile bytes')
    const elsewhere = join(f.home, 'elsewhere')
    mkdirSync(elsewhere)
    symlinkSync(elsewhere, join(f.config, 'skills'), 'junction')
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(readFileSync(join(f.config, 'plugins', 'private'), 'utf8')).toBe('profile bytes')
    expect(readlinkSync(join(f.config, 'skills'))).toBe(elsewhere)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(join(f.config, 'plugins')))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(join(f.config, 'skills')))
    expect(lstatSync(join(f.config, 'projects')).isSymbolicLink()).toBe(true)
  })

  it('makes no junction for a shared name that is a file in the default folder, and names it', async () => {
    const f = fixture()
    writeFileSync(join(f.home, '.claude', 'hooks'), 'a file where a folder belongs')
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(existsSync(join(f.config, 'hooks'))).toBe(false)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Not shared: hooks .*not a folder/))
    expect(warn.mock.calls[0][0]).not.toContain(f.home)
    expect(DIRECTORIES.filter((n) => n !== 'hooks').every((n) => lstatSync(join(f.config, n)).isSymbolicLink())).toBe(
      true
    )
    expect(readFileSync(join(f.home, '.claude', 'hooks'), 'utf8')).toBe('a file where a folder belongs')
  })

  // A file symbolic link needs elevation or Developer Mode on Windows; the Mac case covers the rule.
  it.skipIf(process.platform === 'win32')(
    'makes no junction for a shared name that is a link to a file in the default folder',
    async () => {
      const f = fixture()
      writeFileSync(join(f.home, 'a-file'), 'bytes')
      symlinkSync(join(f.home, 'a-file'), join(f.home, '.claude', 'agents'))
      const warn = vi.fn()
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
      expect(existsSync(join(f.config, 'agents'))).toBe(false)
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Not shared: agents /))
    }
  )

  it('skips a dangling default-side junction with a warning and links the other eight', async () => {
    const f = fixture()
    symlinkSync(join(f.home, 'missing-folder'), join(f.home, '.claude', 'hooks'), 'junction')
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(existsSync(join(f.config, 'hooks'))).toBe(false)
    expect(lstatSync(join(f.home, '.claude', 'hooks')).isSymbolicLink()).toBe(true)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/dangling.*hooks/i))
    expect(DIRECTORIES.filter((n) => n !== 'hooks').every((n) => lstatSync(join(f.config, n)).isSymbolicLink())).toBe(
      true
    )
  })

  it('stops the launch when a default folder is gone right after it was made, and the next launch completes', async () => {
    const f = fixture()
    const agents = join(f.home, '.claude', 'agents')
    let seen = 0
    vi.mocked(lstatSync).mockImplementation(((path: string, options?: object) => {
      // The second look at the just-made default folder finds nothing (removed by something else).
      if (String(path) === agents && ++seen === 2) throw errno('ENOENT')
      return actual.lstatSync(path, options as never)
    }) as typeof lstatSync)
    try {
      await expect(prepareClaudeProfile(f.base, 'p1', { home: f.home, label: 'Work', platform: W })).rejects.toThrow(
        /Claude profile "Work" \(p1\) could not be prepared: The shared folder agents vanished/
      )
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
    }
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    for (const name of DIRECTORIES) expect(lstatSync(join(f.config, name)).isSymbolicLink()).toBe(true)
  })

  it('stops a launch at a failed junction and completes the folders on the next launch', async () => {
    const f = fixture()
    let calls = 0
    vi.mocked(symlinkSync).mockImplementation((...args: Parameters<typeof symlinkSync>) => {
      if (++calls === 4) throw errno('EPERM')
      return actual.symlinkSync(...args)
    })
    try {
      await expect(prepareClaudeProfile(f.base, 'p1', { home: f.home, label: 'Work', platform: W })).rejects.toThrow(
        /Claude profile "Work" \(p1\) could not be prepared/
      )
    } finally {
      vi.mocked(symlinkSync).mockImplementation(actual.symlinkSync)
    }
    expect(DIRECTORIES.filter((name) => existsSync(join(f.config, name)))).toEqual(DIRECTORIES.slice(0, 3))
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    for (const name of DIRECTORIES) expect(lstatSync(join(f.config, name)).isSymbolicLink()).toBe(true)
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('the settings.json seed on Windows', () => {
  const seeded = (f: { config: string }): unknown => JSON.parse(readFileSync(join(f.config, 'settings.json'), 'utf8'))

  it('copies only theme and skipDangerousModePermissionPrompt, by value', async () => {
    const f = fixture({
      theme: 'light-daltonized',
      skipDangerousModePermissionPrompt: true,
      model: 'opus',
      hooks: { Stop: [] },
      env: { SECRET_NAME: 'value' },
      autoUpdatesChannel: 'latest'
    })
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seeded(f)).toEqual({ theme: 'light-daltonized', skipDangerousModePermissionPrompt: true })
    expect(lstatSync(join(f.config, 'settings.json')).nlink).toBe(1)
    expect(temporaries(f.config)).toEqual([])
  })

  it('copies a key only when the default has it', async () => {
    const f = fixture({ skipDangerousModePermissionPrompt: false, autoUpdatesChannel: 'latest' })
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seeded(f)).toEqual({ skipDangerousModePermissionPrompt: false })
  })

  it('copies a key only with its type: theme a string, the bypass choice a boolean', async () => {
    const f = fixture({ theme: 'dark', skipDangerousModePermissionPrompt: 'yes' })
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seeded(f)).toEqual({ theme: 'dark' })
  })

  it('reads a default that starts with a byte-order mark', async () => {
    const f = fixture('\uFEFF{"skipDangerousModePermissionPrompt":true}')
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seeded(f)).toEqual({ skipDangerousModePermissionPrompt: true })
  })

  it.each([
    ['holds neither key', { model: 'opus' }],
    ['holds both keys with the wrong types', { theme: 7, skipDangerousModePermissionPrompt: { enabled: true } }],
    ['is absent', ABSENT],
    ['does not parse', '{broken'],
    ['is not an object', '["theme"]'],
    ['is larger than 1 MB', JSON.stringify({ theme: 'dark', filler: 'x'.repeat(1024 * 1024) })]
  ])('writes nothing and raises nothing when the default %s', async (_label, settings) => {
    const f = fixture(settings)
    const warn = vi.fn()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    expect(existsSync(join(f.config, 'settings.json'))).toBe(false)
    expect(warn).not.toHaveBeenCalled()
  })

  it('writes once and never again, even when the default changes later', async () => {
    const f = fixture({ theme: 'dark', skipDangerousModePermissionPrompt: true })
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const file = join(f.config, 'settings.json')
    const old = new Date(Date.now() - 60_000)
    utimesSync(file, old, old)
    const before = lstatSync(file)
    writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ theme: 'light' }))
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seeded(f)).toEqual({ theme: 'dark', skipDangerousModePermissionPrompt: true })
    expect(lstatSync(file).mtimeMs).toBe(before.mtimeMs)
    expect(lstatSync(file).ino).toBe(before.ino)
  })

  it.each(['the account file', 'a folder'])('never touches %s already at that name', async (kind) => {
    const f = fixture()
    const file = join(f.config, 'settings.json')
    mkdirSync(f.config, { recursive: true })
    if (kind === 'a folder') mkdirSync(file)
    else writeFileSync(file, '{"model":"sonnet","theme":"light"}')
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    if (kind === 'a folder') expect(readdirSync(file)).toEqual([])
    else expect(readFileSync(file, 'utf8')).toBe('{"model":"sonnet","theme":"light"}')
  })

  it('leaves in place a file a running pane writes just before the seed is published', async () => {
    const f = fixture()
    const file = join(f.config, 'settings.json')
    vi.mocked(linkSync).mockImplementation((from, to) => {
      if (String(to) === file) actual.writeFileSync(file, '{"cli":true}')
      return actual.linkSync(from, to)
    })
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(linkSync).mockImplementation(actual.linkSync)
    }
    expect(readFileSync(file, 'utf8')).toBe('{"cli":true}')
    expect(temporaries(f.config)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it.each(['the publish', 'the write'])(
    'a seed that fails at %s warns, leaves no file and no temp file, and the launch goes on',
    async (step) => {
      const f = fixture()
      const file = join(f.config, 'settings.json')
      if (step === 'the publish')
        vi.mocked(linkSync).mockImplementation(() => {
          throw errno('ENOSPC')
        })
      else
        vi.mocked(writeFileSync).mockImplementation(((path: string, data: string, options?: object) => {
          if (String(path).startsWith(`${file}.vc-`)) {
            actual.writeFileSync(path, data.slice(0, 5), options as never)
            throw errno('ENOSPC')
          }
          return actual.writeFileSync(path, data, options as never)
        }) as typeof writeFileSync)
      const warn = vi.fn()
      try {
        await expect(prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })).resolves.toEqual(
          profileLaunchEnv(f.base, 'p1')
        )
      } finally {
        vi.mocked(linkSync).mockImplementation(actual.linkSync)
        vi.mocked(writeFileSync).mockImplementation(actual.writeFileSync)
      }
      expect(existsSync(file)).toBe(false)
      expect(temporaries(f.config)).toEqual([])
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('(ENOSPC)'))
      expect(warn.mock.calls[0][0]).not.toContain(f.config)
      // The next launch seeds.
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
      expect(seeded(f)).toEqual({ theme: 'dark', skipDangerousModePermissionPrompt: true })
    }
  )
})

describe('the settings.json seed on Windows', () => {
  const real = (path: string): string => join(actual.realpathSync(join(path, '..')), basename(path))
  const SEED_TEMP = /^settings\.json\.vc-[0-9a-f-]{36}\.tmp$/
  const seedTemps = (dir: string): string[] => actual.readdirSync(dir).filter((n) => SEED_TEMP.test(n))

  it('never reads more than 1 MB and one byte of the default, whatever its size', async () => {
    const f = fixture(JSON.stringify({ theme: 'dark', filler: 'x'.repeat(3 * 1024 * 1024) }))
    const source = join(f.home, '.claude', 'settings.json')
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    // The bounded read ran, and exactly the limit plus one byte came back from it, never the whole file.
    expect(readSync).toHaveBeenCalled()
    const returned = vi.mocked(readSync).mock.results.reduce((sum, result) => sum + Number(result.value), 0)
    expect(returned).toBe(1024 * 1024 + 1)
    expect(vi.mocked(readFileSync).mock.calls.some(([path]) => String(path) === source)).toBe(false)
    expect(existsSync(join(f.config, 'settings.json'))).toBe(false)
  })

  it('warns when the default exists but cannot be read, and stays silent when it is absent', async () => {
    const f = fixture()
    const source = join(f.home, '.claude', 'settings.json')
    vi.mocked(openSync).mockImplementation(((path: string, ...rest: unknown[]) => {
      if (String(path) === source) throw errno('EACCES')
      return (actual.openSync as (...a: unknown[]) => number)(path, ...rest)
    }) as typeof openSync)
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(openSync).mockImplementation(actual.openSync)
    }
    expect(existsSync(join(f.config, 'settings.json'))).toBe(false)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('(EACCES)'))
    expect(warn.mock.calls[0][0]).not.toContain(f.home)
  })

  /** The seed's own unlinks of settings.json, if any: there must never be one. */
  const unlinksOf = (file: string): unknown[] =>
    vi.mocked(unlinkSync).mock.calls.filter(([path]) => String(path) === file || String(path) === real(file))

  it('leaves both names and one warning when its temp name cannot be removed; the next launch leaves one name', async () => {
    const f = fixture()
    const file = join(f.config, 'settings.json')
    let failed = false
    vi.mocked(unlinkSync).mockClear()
    vi.mocked(unlinkSync).mockImplementation((path) => {
      if (!failed && SEED_TEMP.test(basename(String(path)))) {
        failed = true
        throw errno('EPERM')
      }
      return actual.unlinkSync(path)
    })
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    // Nothing is rolled back: the seed stays published, under two names until the next launch.
    const bytes = actual.readFileSync(file, 'utf8')
    expect(JSON.parse(bytes)).toEqual({ theme: 'dark', skipDangerousModePermissionPrompt: true })
    expect(seedTemps(f.config)).toHaveLength(1)
    expect(lstatSync(file).nlink).toBe(2)
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/\(EPERM\); the next launch removes the leftover temp file; until then settings\.json/)
    )
    expect(unlinksOf(file)).toEqual([])
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seedTemps(f.config)).toEqual([])
    expect(lstatSync(file).nlink).toBe(1)
    expect(actual.readFileSync(file, 'utf8')).toBe(bytes)
    expect(unlinksOf(file)).toEqual([])
  })

  it('never removes a settings.json a pane saved after the seed was published', async () => {
    const f = fixture()
    const file = join(f.config, 'settings.json')
    let failed = false
    vi.mocked(unlinkSync).mockClear()
    vi.mocked(unlinkSync).mockImplementation((path) => {
      if (!failed && SEED_TEMP.test(basename(String(path)))) {
        // Between the link and the cleanup, a running pane saves its own settings.json (temp file, then rename).
        failed = true
        actual.writeFileSync(`${file}.cli`, '{"model":"sonnet"}')
        actual.renameSync(`${file}.cli`, file)
        throw errno('EPERM')
      }
      return actual.unlinkSync(path)
    })
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    expect(actual.readFileSync(file, 'utf8')).toBe('{"model":"sonnet"}')
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('(EPERM)'))
    expect(unlinksOf(file)).toEqual([])
    // The next launch removes the leftover temp name and keeps the pane's file.
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seedTemps(f.config)).toEqual([])
    expect(actual.readFileSync(file, 'utf8')).toBe('{"model":"sonnet"}')
    expect(lstatSync(file).nlink).toBe(1)
  })

  it('leaves the seed in place, with one name and no warning, when the temp name is already gone at cleanup', async () => {
    const f = fixture()
    const file = join(f.config, 'settings.json')
    vi.mocked(unlinkSync).mockImplementation((path) => {
      if (SEED_TEMP.test(basename(String(path)))) {
        actual.unlinkSync(path)
        throw errno('ENOENT')
      }
      return actual.unlinkSync(path)
    })
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    expect(JSON.parse(actual.readFileSync(file, 'utf8'))).toEqual({
      theme: 'dark',
      skipDangerousModePermissionPrompt: true
    })
    expect(lstatSync(file).nlink).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('sweeps only names in the exact shape this code makes, and one that cannot go does not stop the others', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const ours = [
      'settings.json.vc-0f0e0d0c-0b0a-4908-8706-050403020100.tmp',
      'settings.json.vc-11111111-2222-4333-a444-555555555555.tmp'
    ]
    const notOurs = [
      'settings.json.vc-0123456789abcdef0123456789abcdef0123.tmp', // 36 hex characters, no dashes
      'settings.json.vc-0F0E0D0C-0B0A-4908-8706-050403020100.tmp', // upper case
      'settings.json.vc-0f0e0d0c-0b0a-1908-8706-050403020100.tmp' // not a version 4 UUID
    ]
    for (const name of [...ours, ...notOurs]) writeFileSync(join(f.config, name), 'x')
    const busy = real(join(f.config, ours[0]))
    vi.mocked(unlinkSync).mockImplementation((path) => {
      if (String(path) === busy || String(path) === join(f.config, ours[0])) throw errno('EPERM')
      return actual.unlinkSync(path)
    })
    const warn = vi.fn()
    try {
      await prepareClaudeProfile(f.base, 'p1', { home: f.home, warn, platform: W })
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    expect(existsSync(join(f.config, ours[0]))).toBe(true) // the one that could not go
    expect(existsSync(join(f.config, ours[1]))).toBe(false) // removed although the first failed
    for (const name of notOurs) expect(existsSync(join(f.config, name))).toBe(true)
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('(EPERM)'))
  })

  it('removes a temp name a crash left as a second name of settings.json', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const file = join(f.config, 'settings.json')
    const bytes = actual.readFileSync(file, 'utf8')
    linkSync(file, join(f.config, 'settings.json.vc-0f0e0d0c-0b0a-4908-8706-050403020100.tmp'))
    expect(lstatSync(file).nlink).toBe(2)
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(seedTemps(f.config)).toEqual([])
    expect(lstatSync(file).nlink).toBe(1)
    expect(actual.readFileSync(file, 'utf8')).toBe(bytes)
  })
})

describe('the account purge on Windows', () => {
  async function prepared(signIn = '.credentials.json'): Promise<ReturnType<typeof fixture>> {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    // A sign-in stand-in (empty, not a sign-in), private state, and a junction nested inside a private folder.
    writeFileSync(join(f.store, signIn), '')
    writeFileSync(join(f.config, 'history.jsonl'), 'private')
    mkdirSync(join(f.config, 'sessions'))
    writeFileSync(join(f.config, 'sessions', '100.json'), 'private')
    mkdirSync(join(f.config, 'private-dir'))
    symlinkSync(join(f.home, '.claude', 'skills'), join(f.config, 'private-dir', 'nested'), 'junction')
    return f
  }
  const sharedBytes = (f: { home: string }): string[] =>
    ['projects', 'skills', 'plugins'].map((dir) => actual.readFileSync(join(f.home, '.claude', dir, 'keep'), 'utf8'))
  // The purge walks the real path of the profile folder (on the Mac, /tmp is itself a link to /private/tmp).
  const real = (path: string): string => join(actual.realpathSync(join(path, '..')), basename(path))
  const stopped = (entry: string, code: string): string => `Profile purge stopped at ${entry} (${code})`
  /** Lists `config` first in the profile folder, whatever order the disk gives. */
  function configFirst(f: { store: string }): void {
    const store = actual.realpathSync(f.store)
    vi.mocked(readdirSync).mockImplementation(((path: string) => {
      const names = actual.readdirSync(path)
      if (String(path) !== store) return names
      return [...names.filter((n) => n === 'config'), ...names.filter((n) => n !== 'config')]
    }) as typeof readdirSync)
  }
  /** lstat answers as if the folder were a volume mounted there (another device number). */
  function onAnotherVolume(path: string): void {
    vi.mocked(lstatSync).mockImplementation(((p: string, options?: { bigint?: boolean }) => {
      const s = actual.lstatSync(p, options as never)
      if (String(p) !== path || !options?.bigint) return s
      return Object.assign(Object.create(Object.getPrototypeOf(s)), s, { dev: (s.dev as unknown as bigint) + 1n })
    }) as typeof lstatSync)
  }

  it('never follows a junction: every shared file survives and the profile folder is gone', async () => {
    const f = await prepared()
    const before = defaultSnapshot(f.home)
    for (const fn of [rmSync, statSync, chmodSync, readFileSync, openSync]) vi.mocked(fn).mockClear()
    purgeClaudeProfile(f.base, 'p1', W)
    expect(existsSync(f.store)).toBe(false)
    expect(existsSync(join(f.base, 'profiles'))).toBe(true)
    expect(sharedBytes(f)).toEqual(['shared bytes', 'shared bytes', 'shared bytes'])
    expect(defaultSnapshot(f.home)).toEqual(before)
    // No recursive remove, no following stat, no mode change, and the sign-in file is never opened.
    expect(rmSync).not.toHaveBeenCalled()
    expect(statSync).not.toHaveBeenCalled()
    expect(chmodSync).not.toHaveBeenCalled()
    expect(readFileSync).not.toHaveBeenCalled()
    expect(openSync).not.toHaveBeenCalled()
  })

  it('stops at a failed junction unlink, names it relative to the profile folder, and removes nothing after it', async () => {
    const f = await prepared()
    const failing = real(join(f.config, 'projects'))
    const removals: string[] = []
    vi.mocked(unlinkSync).mockImplementation((path) => {
      removals.push(String(path))
      if (String(path) === failing) throw errno('EPERM')
      return actual.unlinkSync(path)
    })
    vi.mocked(rmdirSync).mockImplementation(((path: string) => {
      removals.push(String(path))
      return actual.rmdirSync(path)
    }) as typeof rmdirSync)
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'projects'), 'EPERM'))
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
      vi.mocked(rmdirSync).mockImplementation(actual.rmdirSync)
    }
    expect(removals.at(-1)).toBe(failing)
    expect(lstatSync(failing).isSymbolicLink()).toBe(true)
    expect(existsSync(f.store)).toBe(true)
    expect(sharedBytes(f)).toEqual(['shared bytes', 'shared bytes', 'shared bytes'])
  })

  it.each(['.credentials.json', '.CREDENTIALS.JSON'])(
    'removes the sign-in file %s first, so a purge stopped by a busy file leaves no sign-in',
    async (name) => {
      const f = await prepared(name)
      const busy = real(join(f.config, 'history.jsonl'))
      vi.mocked(unlinkSync).mockImplementation((path) => {
        if (String(path) === busy) throw errno('EBUSY')
        return actual.unlinkSync(path)
      })
      configFirst(f)
      try {
        expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'history.jsonl'), 'EBUSY'))
      } finally {
        vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
        vi.mocked(readdirSync).mockImplementation(actual.readdirSync)
      }
      expect(actual.readdirSync(f.store).some((n) => n.toLowerCase() === '.credentials.json')).toBe(false)
      expect(existsSync(busy)).toBe(true)
      expect(sharedBytes(f)).toEqual(['shared bytes', 'shared bytes', 'shared bytes'])
    }
  )

  it.each(['a junction to another folder', 'another real folder'])(
    'stops when a folder it entered is swapped for %s, and deletes nothing in its place',
    async (swap) => {
      const f = await prepared()
      const sessions = real(join(f.config, 'sessions'))
      const victim = join(f.home, 'victim')
      mkdirSync(victim)
      writeFileSync(join(victim, '100.json'), 'not the account’s')
      vi.mocked(readdirSync).mockImplementation(((path: string) => {
        const names = actual.readdirSync(path)
        if (String(path) === sessions) {
          // Between the walk's own lstat and its removals, the folder name comes to hold something else.
          actual.renameSync(sessions, `${sessions}-aside`)
          if (swap === 'another real folder') {
            actual.mkdirSync(sessions)
            actual.writeFileSync(join(sessions, '100.json'), 'not the account’s')
          } else actual.symlinkSync(victim, sessions, 'junction')
        }
        return names
      }) as typeof readdirSync)
      try {
        expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'sessions'), 'CHANGED'))
      } finally {
        vi.mocked(readdirSync).mockImplementation(actual.readdirSync)
      }
      const replaced = swap === 'another real folder' ? sessions : victim
      expect(actual.readFileSync(join(replaced, '100.json'), 'utf8')).toBe('not the account’s')
      expect(actual.readFileSync(join(`${sessions}-aside`, '100.json'), 'utf8')).toBe('private')
      expect(sharedBytes(f)).toEqual(['shared bytes', 'shared bytes', 'shared bytes'])
    }
  )

  it('never enters a folder on another volume', async () => {
    const f = await prepared()
    const sessions = real(join(f.config, 'sessions'))
    onAnotherVolume(sessions)
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'sessions'), 'OTHER_VOLUME'))
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
    }
    expect(actual.readFileSync(join(sessions, '100.json'), 'utf8')).toBe('private')
  })

  it('refuses a profile folder on another volume than the profiles folder, deleting nothing', async () => {
    const f = await prepared()
    onAnotherVolume(actual.realpathSync(f.store))
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped('.', 'OTHER_VOLUME'))
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
    }
    expect(existsSync(join(f.store, '.credentials.json'))).toBe(true)
    expect(existsSync(join(f.config, 'history.jsonl'))).toBe(true)
  })

  // The Windows twins of the purge refusals in claudeProfileConfig.test.ts: the same expectations, and the reason in
  // words with no path.
  it.each(['..', '../home', '', '/tmp'])('refuses the invalid purge id %j and says so', (id) => {
    const f = fixture()
    expect(() => purgeClaudeProfile(f.base, id, W)).toThrow(/profile id/)
    expect(() => purgeClaudeProfile(f.base, id, W)).toThrow(stopped('.', 'INVALID_ID') + ': invalid profile id')
  })

  it.each([
    ['base', 'the Vibechemy folder'],
    ['profiles', 'the profiles folder'],
    ['p1', "the account's folder"]
  ])('refuses a linked %s folder and names it, without a path', (part, which) => {
    const f = fixture()
    if (part === 'base') symlinkSync(f.home, f.base, 'junction')
    else {
      mkdirSync(f.base)
      if (part === 'profiles') symlinkSync(f.home, join(f.base, 'profiles'), 'junction')
      else {
        mkdirSync(join(f.base, 'profiles'))
        symlinkSync(f.home, join(f.base, 'profiles', 'p1'), 'junction')
      }
    }
    let message = ''
    try {
      purgeClaudeProfile(f.base, 'p1', W)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toMatch(/symlink/)
    expect(message).toBe(`${stopped('.', 'LINKED')}: ${which} is a symlink or junction where a real folder must be`)
    expect(message).not.toContain(f.home)
    expect(lstatSync(join(f.home, '.claude')).isDirectory()).toBe(true)
  })

  it.each([
    ['before its next child', ['100.json', '200.json']],
    ['before its own removal', ['100.json']]
  ])('names the folder being checked when it changes %s, and deletes nothing in its place', async (_when, children) => {
    const f = await prepared()
    const sessions = real(join(f.config, 'sessions'))
    for (const child of children) writeFileSync(join(sessions, child), 'private')
    const victim = join(f.home, 'victim')
    mkdirSync(victim)
    for (const child of children) writeFileSync(join(victim, child), 'not the account’s')
    let swapped = false
    vi.mocked(unlinkSync).mockImplementation((path) => {
      actual.unlinkSync(path)
      if (!swapped && String(path).startsWith(sessions + (process.platform === 'win32' ? '\\' : '/'))) {
        // Right after the first child goes, the folder name comes to hold a junction to another folder.
        swapped = true
        actual.renameSync(sessions, `${sessions}-aside`)
        actual.symlinkSync(victim, sessions, 'junction')
      }
    })
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'sessions'), 'CHANGED'))
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    for (const child of children) expect(actual.readFileSync(join(victim, child), 'utf8')).toBe('not the account’s')
  })

  it('keeps the code of a check that fails for another reason than a change', async () => {
    const f = await prepared()
    const sessions = real(join(f.config, 'sessions'))
    let looks = 0
    vi.mocked(lstatSync).mockImplementation(((p: string, options?: { bigint?: boolean }) => {
      // The walk's first look at the folder succeeds; its next check is refused by the file system.
      if (String(p) === sessions && options?.bigint && ++looks === 2) throw errno('EACCES')
      return actual.lstatSync(p, options as never)
    }) as typeof lstatSync)
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped(join('config', 'sessions'), 'EACCES'))
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
    }
    expect(actual.readFileSync(join(sessions, '100.json'), 'utf8')).toBe('private')
  })

  it('refuses at once a profile folder that reads as a link when the purge takes hold of it', async () => {
    const f = await prepared()
    const root = actual.realpathSync(f.store)
    const link = join(f.home, 'a-link')
    actual.symlinkSync(f.home, link, 'junction')
    const linkStats = actual.lstatSync(link, { bigint: true })
    vi.mocked(lstatSync).mockImplementation(((p: string, options?: { bigint?: boolean }) =>
      String(p) === root && options?.bigint ? linkStats : actual.lstatSync(p, options as never)) as typeof lstatSync)
    vi.mocked(readdirSync).mockClear()
    try {
      expect(() => purgeClaudeProfile(f.base, 'p1', W)).toThrow(stopped('.', 'CHANGED'))
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
    }
    // Refused before it is listed: listing a junction would already read the folder it points to.
    expect(vi.mocked(readdirSync).mock.calls.some(([path]) => String(path) === root)).toBe(false)
    expect(existsSync(join(f.store, '.credentials.json'))).toBe(true)
  })

  it('skips a top-level link that vanished before its unlink', async () => {
    const f = await prepared()
    const extra = join(actual.realpathSync(f.store), 'extra-link')
    actual.symlinkSync(join(f.home, '.claude', 'skills'), extra, 'junction')
    vi.mocked(unlinkSync).mockImplementation((path) => {
      actual.unlinkSync(path)
      if (String(path) === extra) throw errno('ENOENT')
    })
    try {
      purgeClaudeProfile(f.base, 'p1', W)
    } finally {
      vi.mocked(unlinkSync).mockImplementation(actual.unlinkSync)
    }
    expect(existsSync(f.store)).toBe(false)
    expect(actual.readFileSync(join(f.home, '.claude', 'skills', 'keep'), 'utf8')).toBe('shared bytes')
  })

  it('skips a top-level entry that vanished after the listing', async () => {
    const f = await prepared()
    const store = actual.realpathSync(f.store)
    vi.mocked(readdirSync).mockImplementation(((path: string) => {
      const names = actual.readdirSync(path)
      return String(path) === store ? ['.credentials.json.tmp', ...names] : names
    }) as typeof readdirSync)
    try {
      purgeClaudeProfile(f.base, 'p1', W)
    } finally {
      vi.mocked(readdirSync).mockImplementation(actual.readdirSync)
    }
    expect(existsSync(f.store)).toBe(false)
  })
})

describe('reserved Windows names', () => {
  it.each(['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9'])(
    'refuses %s as a profile folder with the profile error, reads it unknown and purges nothing',
    async (id) => {
      const f = fixture()
      await expect(prepareClaudeProfile(f.base, id, { home: f.home, label: 'Work', platform: W })).rejects.toThrow(
        `Claude profile "Work" (${id}) could not be prepared: Invalid profile id: "${id}" is a reserved Windows device name.`
      )
      expect(claudeProfileSignIn(f.base, id, W)).toBe('unknown')
      expect(() => purgeClaudeProfile(f.base, id, W)).not.toThrow()
      // Refused before any folder was made (a path ending in a device name is never touched on a Windows host).
      expect(existsSync(f.base)).toBe(false)
    }
  )

  it('accepts names that only start like a device', async () => {
    const f = fixture()
    for (const id of ['console', 'com0', 'nul-2', 'lpt10'])
      await expect(prepareClaudeProfile(f.base, id, { home: f.home, platform: W })).resolves.toBeDefined()
  })
})

describe('the config file an identity read or trust write uses', () => {
  it('is the account own .claude.json under the launch base, or the default one in the home folder', () => {
    expect(claudeLoginConfigFile('/base', '/home', 'p1', W)).toBe(
      join('/base', 'profiles', 'p1', 'config', '.claude.json')
    )
    expect(claudeLoginConfigFile('/base', '/home', null, W)).toBe(join('/home', '.claude.json'))
  })

  it.each(['con', 'nul', 'COM1', 'lpt9'])('is refused for %s on Windows before any file call', (id) => {
    expect(() => claudeLoginConfigFile('/base', '/home', id, W)).toThrow(/reserved Windows device name/)
    expect(claudeLoginConfigFile('/base', '/home', id, 'darwin')).toBe(
      join('/base', 'profiles', id, 'config', '.claude.json')
    )
  })
})

describe('the sign-in check on Windows', () => {
  it('reads presence only: a regular file is signed in, nothing there is signed out, anything else unknown', async () => {
    const f = fixture()
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('signed-out')
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('signed-out')
    const file = join(f.store, '.credentials.json')
    writeFileSync(file, '')
    vi.mocked(readFileSync).mockClear()
    vi.mocked(openSync).mockClear()
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('signed-in')
    expect(readFileSync).not.toHaveBeenCalled()
    expect(openSync).not.toHaveBeenCalled()
    // A second name for the file (a hard link) reads unknown, as the sibling readers require one name.
    linkSync(file, join(f.home, 'second-name'))
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('unknown')
    unlinkSync(join(f.home, 'second-name'))
    unlinkSync(file)
    mkdirSync(file)
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('unknown')
    rmdirSync(file)
    symlinkSync(join(f.home, '.claude'), file, 'junction')
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('unknown')
    expect(claudeProfileSignIn(f.base, 'p2', W)).toBe('signed-out')
    expect(claudeProfileSignIn(f.base, '..', W)).toBe('unknown')
  })

  it('reads unknown through a profile folder replaced by a junction', async () => {
    const f = fixture()
    mkdirSync(join(f.base, 'profiles'), { recursive: true })
    const outside = join(f.home, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, '.credentials.json'), '')
    symlinkSync(outside, f.store, 'junction')
    expect(claudeProfileSignIn(f.base, 'p1', W)).toBe('unknown')
  })
})

describe('folder trust in an account config on Windows', () => {
  it('records the trust key Claude reads for a Windows folder under the lock', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home, platform: W })
    const file = join(f.config, '.claude.json')
    const cwd = 'C:\\work\\other repo\\'
    expect(await trustClaudeFolder(file, cwd, { platform: W })).toBe(true)
    const config = JSON.parse(readFileSync(file, 'utf8'))
    expect(claudeProjectKey(cwd, W)).toBe('C:/work/other repo')
    expect(config.projects['C:/work/other repo']).toEqual({ hasTrustDialogAccepted: true })
    expect(config.projects['C:/work/repo']).toEqual({ hasTrustDialogAccepted: true })
    expect(existsSync(file + '.lock')).toBe(false)
    expect(await trustClaudeFolder(file, cwd, { platform: W })).toBe(false)
  })
})

describe.runIf(process.platform === 'win32')('real junctions on this Windows host', () => {
  it('makes nine junctions and no file link, and removing the account leaves the default folders whole', async () => {
    const f = fixture()
    await prepareClaudeProfile(f.base, 'p1', { home: f.home })
    // The host's own platform takes the Windows branch: every link asked for as a junction, never a directory link
    // that an elevated shell could also make.
    const calls = vi.mocked(symlinkSync).mock.calls
    expect(calls).toHaveLength(9)
    for (const call of calls) expect(call[2]).toBe('junction')
    for (const name of DIRECTORIES) expect(lstatSync(join(f.config, name)).isSymbolicLink()).toBe(true)
    for (const name of FILES) {
      const entry = existsSync(join(f.config, name)) ? lstatSync(join(f.config, name)) : null
      expect(entry?.isSymbolicLink() ?? false).toBe(false)
    }
    writeFileSync(join(f.config, 'skills', 'through-junction'), 'written by a profile pane')
    expect(readFileSync(join(f.home, '.claude', 'skills', 'through-junction'), 'utf8')).toBe(
      'written by a profile pane'
    )
    writeFileSync(join(f.store, '.credentials.json'), '')
    expect(claudeProfileSignIn(f.base, 'p1')).toBe('signed-in')
    vi.mocked(rmSync).mockClear()
    purgeClaudeProfile(f.base, 'p1')
    expect(rmSync).not.toHaveBeenCalled()
    expect(existsSync(f.store)).toBe(false)
    expect(readFileSync(join(f.home, '.claude', 'skills', 'through-junction'), 'utf8')).toBe(
      'written by a profile pane'
    )
    for (const dir of ['projects', 'skills', 'plugins'])
      expect(readFileSync(join(f.home, '.claude', dir, 'keep'), 'utf8')).toBe('shared bytes')
  })
})
