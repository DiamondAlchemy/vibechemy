import { describe, it, expect, vi } from 'vitest'
import { mergePath, repairPath, repairWindowsPath, HOMEBREW_SENTINEL, FALLBACK_DIRS } from './pathRepair'

// Exercise the Darwin PATH contract even when the test runner has a Windows home directory.
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => '/home/tester'
}))

describe('mergePath', () => {
  it('keeps current entries first and appends missing ones without duplicates', () => {
    expect(mergePath('/usr/bin:/bin', '/opt/homebrew/bin:/usr/bin', ['/usr/local/bin'], 'darwin')).toBe(
      '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin'
    )
  })
  it.each(['darwin', 'linux'] as const)('keeps distinct POSIX entries differing only by case on %s', (platform) => {
    expect(mergePath('/Tools:/bin', '/tools:/Tools', ['/TOOLS', '/tools'], platform)).toBe('/Tools:/bin:/tools:/TOOLS')
  })
  it('tolerates undefined captured PATH', () => {
    expect(mergePath('/usr/bin', undefined, ['/opt/homebrew/bin'], 'darwin')).toBe('/usr/bin:/opt/homebrew/bin')
  })
  it('tolerates empty current PATH', () => {
    expect(mergePath('', '/opt/homebrew/bin', [], 'darwin')).toBe('/opt/homebrew/bin')
  })
})

describe('repairPath', () => {
  it('on Windows keeps the original PATH spelling and appends only installed CLI directories, once', () => {
    const env = {
      Path: 'C:\\Windows\\System32;D:\\PROFILES\\TEST\\.LOCAL\\BIN;c:\\windows\\system32',
      USERPROFILE: 'D:\\Profiles\\Test',
      LOCALAPPDATA: 'D:\\Local Data',
      APPDATA: 'D:\\Roaming Data'
    }
    const dirs = [
      'D:\\Profiles\\Test\\.local\\bin',
      'D:\\Local Data\\Programs\\OpenAI\\Codex\\bin',
      'D:\\Roaming Data\\npm',
      'D:\\Profiles\\Test\\.bun\\bin',
      'D:\\Profiles\\Test\\.grok\\bin',
      'D:\\Profiles\\Test\\.kimi-code\\bin'
    ]
    const installed = new Set(dirs.filter((dir) => !dir.includes('.grok')))
    const capture = vi.fn()
    repairPath(env, capture, 'win32', (dir) => installed.has(dir))
    const expected = ['C:\\Windows\\System32', 'D:\\PROFILES\\TEST\\.LOCAL\\BIN', dirs[1], dirs[2], dirs[3], dirs[5]]
    expect(env.Path).toBe(expected.join(';'))
    expect(env).not.toHaveProperty('PATH')
    repairPath(env, capture, 'win32', (dir) => installed.has(dir))
    expect(env.Path).toBe(expected.join(';'))
    installed.add(dirs[4])
    repairPath(env, capture, 'win32', (dir) => installed.has(dir))
    expect(env.Path).toBe([...expected, dirs[4]].join(';'))
    expect(capture).not.toHaveBeenCalled()
  })
  it('on Windows adds the Antigravity folder last, and only once it exists', () => {
    const env: Record<string, string | undefined> = {
      Path: 'C:\\Windows\\System32',
      USERPROFILE: 'C:\\Profiles\\Test User',
      LOCALAPPDATA: 'C:\\Profiles\\Test User\\AppData\\Local'
    }
    const agy = 'C:\\Profiles\\Test User\\AppData\\Local\\agy\\bin'
    const local = 'C:\\Profiles\\Test User\\.local\\bin'
    const existing = new Set([local])
    repairPath(env, vi.fn(), 'win32', (dir) => existing.has(dir))
    expect(env.Path).toBe(['C:\\Windows\\System32', local].join(';'))
    // The Agents page re-runs the same repair before each probe: a folder created after boot joins then.
    existing.add(agy)
    repairWindowsPath(env, (dir) => existing.has(dir))
    expect(env.Path).toBe(['C:\\Windows\\System32', local, agy].join(';'))
    repairWindowsPath(env, (dir) => existing.has(dir))
    expect(env.Path).toBe(['C:\\Windows\\System32', local, agy].join(';'))
  })
  it("on Windows adds Cursor's install folder last once it exists, so an install after boot is found", () => {
    const local = 'C:\\Profiles\\Test User\\AppData\\Local'
    const cursor = local + '\\cursor-agent'
    const env: Record<string, string | undefined> = { Path: 'C:\\Windows\\System32', LOCALAPPDATA: local }
    const existing = new Set<string>()
    repairPath(env, vi.fn(), 'win32', (dir) => existing.has(dir))
    expect(env.Path).toBe('C:\\Windows\\System32')
    existing.add(cursor) // Cursor's installer ran while the app was open
    repairWindowsPath(env, (dir) => existing.has(dir))
    expect(env.Path).toBe(['C:\\Windows\\System32', cursor].join(';'))
    repairWindowsPath(env, (dir) => existing.has(dir)) // the next probe adds nothing twice
    expect(env.Path).toBe(['C:\\Windows\\System32', cursor].join(';'))
  })
  it('on Windows the repair never adds a relative or rootless folder, at boot or later', () => {
    const env: Record<string, string | undefined> = {
      PATH: 'C:\\bin',
      USERPROFILE: 'relative\\home',
      LOCALAPPDATA: '\\Local'
    }
    const directory = vi.fn(() => true)
    repairWindowsPath(env, directory)
    expect(env.PATH).toBe('C:\\bin')
    expect(directory).not.toHaveBeenCalled()
  })
  it('on Windows tolerates missing PATH and missing installer roots without adding relative paths', () => {
    const env: NodeJS.ProcessEnv = {}
    const capture = vi.fn()
    const directory = vi.fn(() => true)
    repairPath(env, capture, 'win32', directory)
    // An unset PATH stays unset when nothing is added: an empty one would search the launch folder.
    expect(env).not.toHaveProperty('PATH')
    expect(directory).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  })
  describe('on Windows, odd profile variables', () => {
    const exists = (): boolean => true
    it('refuses a candidate folder holding a semicolon, which would split into a relative entry', () => {
      const env: Record<string, string | undefined> = { Path: 'C:\\bin', USERPROFILE: 'C:\\Profiles\\a;relative' }
      repairWindowsPath(env, exists)
      repairWindowsPath(env, exists)
      expect(env.Path).toBe('C:\\bin')
    })
    it('needs a drive root or a UNC server and share, never a device, share-less or drive-relative root', () => {
      const odd = [
        '\\\\server',
        '\\\\.',
        '\\\\?',
        '\\\\?\\C:\\Profiles\\a',
        '\\\\.\\C:\\Profiles\\a',
        'C:relative',
        '\\Users'
      ]
      for (const home of odd) {
        const directory = vi.fn(() => true)
        const env: Record<string, string | undefined> = { PATH: 'C:\\bin', USERPROFILE: home, LOCALAPPDATA: home }
        repairWindowsPath(env, directory)
        expect(env.PATH, home).toBe('C:\\bin')
        expect(directory, home).not.toHaveBeenCalled()
      }
      const env: Record<string, string | undefined> = { PATH: 'C:\\bin', USERPROFILE: '\\\\server\\home$\\a' }
      repairWindowsPath(env, (dir) => dir === '\\\\server\\home$\\a\\.local\\bin')
      expect(env.PATH).toBe('C:\\bin;\\\\server\\home$\\a\\.local\\bin')
    })
    it('leaves an unset PATH unset when nothing is added, and sets it when a folder is', () => {
      const env: Record<string, string | undefined> = { USERPROFILE: 'C:\\Profiles\\a' }
      repairWindowsPath(env, () => false)
      expect(env).not.toHaveProperty('PATH')
      repairWindowsPath(env, (dir) => dir === 'C:\\Profiles\\a\\.local\\bin')
      expect(env.PATH).toBe('C:\\Profiles\\a\\.local\\bin')
    })
    it('reads the profile variables whatever their letter case', () => {
      const env: Record<string, string | undefined> = {
        Path: 'C:\\bin',
        UserProfile: 'C:\\Profiles\\a',
        LocalAppData: 'C:\\Profiles\\a\\AppData\\Local',
        AppData: 'C:\\Profiles\\a\\AppData\\Roaming'
      }
      repairWindowsPath(env, () => true)
      expect(env.Path!.split(';')).toEqual([
        'C:\\bin',
        'C:\\Profiles\\a\\.local\\bin',
        'C:\\Profiles\\a\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin',
        'C:\\Profiles\\a\\AppData\\Roaming\\npm',
        'C:\\Profiles\\a\\.bun\\bin',
        'C:\\Profiles\\a\\.grok\\bin',
        'C:\\Profiles\\a\\.kimi-code\\bin',
        'C:\\Profiles\\a\\AppData\\Local\\agy\\bin',
        'C:\\Profiles\\a\\AppData\\Local\\cursor-agent'
      ])
    })
  })
  // A PATH that already includes Homebrew still needs the fallback directories. A CLI installed
  // after boot must be visible when its first pane starts.
  it('still appends the fallback dirs when the homebrew sentinel is present (dev terminal)', () => {
    const capture = vi.fn(() => '/should/not/be/called')
    const env: Record<string, string | undefined> = { PATH: `/usr/bin:${HOMEBREW_SENTINEL}` }
    repairPath(env, capture, 'darwin')
    expect(capture).not.toHaveBeenCalled() // the login-shell probe is the only thing the sentinel skips
    expect(env.PATH!.split(':')).toEqual([
      '/usr/bin',
      HOMEBREW_SENTINEL,
      ...FALLBACK_DIRS.filter((d) => d !== HOMEBREW_SENTINEL)
    ])
  })
  it('merges the captured login-shell PATH plus fallbacks when sentinel is missing', () => {
    const env: Record<string, string | undefined> = { PATH: '/usr/bin:/bin' }
    repairPath(env, () => '/opt/homebrew/bin:/home/x/.local/bin', 'darwin')
    expect(env.PATH!.split(':')).toEqual(
      expect.arrayContaining(['/usr/bin', '/bin', '/opt/homebrew/bin', '/home/x/.local/bin', '/usr/local/bin'])
    )
    expect(env.PATH!.startsWith('/usr/bin:/bin')).toBe(true)
  })
  it('falls back to the known dirs when capture fails', () => {
    const env: Record<string, string | undefined> = { PATH: '/usr/bin' }
    repairPath(env, () => undefined, 'darwin')
    expect(env.PATH!.split(':')).toContain('/opt/homebrew/bin')
    expect(env.PATH!.split(':')).toContain('/usr/local/bin')
  })
  it('covers every agent-installer target dir (a CLI installed after boot must still resolve)', () => {
    const env: Record<string, string | undefined> = { PATH: `/usr/bin:${HOMEBREW_SENTINEL}` }
    repairPath(env, () => undefined, 'darwin')
    // These fallback directories let a new pane find a CLI installed after the app starts.
    for (const dir of ['/.kimi-code/bin', '/.grok/bin', '/.local/bin', '/.bun/bin']) {
      expect(env.PATH).toContain(dir)
    }
  })
  it('is idempotent — repeated boots never duplicate entries', () => {
    const env: Record<string, string | undefined> = { PATH: `/usr/bin:${HOMEBREW_SENTINEL}` }
    repairPath(env, () => undefined, 'darwin')
    const once = env.PATH
    repairPath(env, () => undefined, 'darwin')
    expect(env.PATH).toBe(once)
    const parts = env.PATH!.split(':')
    expect(new Set(parts).size).toBe(parts.length)
  })
})
