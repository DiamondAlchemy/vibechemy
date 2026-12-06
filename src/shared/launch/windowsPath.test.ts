import { describe, expect, it } from 'vitest'
import { hasWindowsRoot, windowsBatchName, windowsEnv } from './windowsPath'

describe('hasWindowsRoot', () => {
  it('accepts a drive root or a UNC server and share, with either slash after the prefix', () => {
    for (const path of [
      'C:\\',
      'c:\\profiles\\me\\.local\\bin',
      'C:/Profiles/me',
      '\\\\server\\share',
      '\\\\server\\share\\bin\\claude.exe',
      '\\\\server\\home$\\a',
      '//server/share/bin',
      '\\\\server/share',
      '\\\\.server\\share',
      '\\\\server\\.share'
    ])
      expect(hasWindowsRoot(path), path).toBe(true)
  })

  it('refuses device paths, dot servers and shares, mixed-slash prefixes and anything without a full root', () => {
    for (const path of [
      '\\\\?\\C:\\bin',
      '\\\\.\\C:\\bin',
      '//?/C:/bin',
      '//./C:/bin',
      '\\\\..\\share',
      '\\\\server\\.',
      '\\\\server\\..',
      '\\\\server\\..\\x',
      '//../share',
      '/\\server/share',
      '\\/server\\share',
      '\\\\server',
      '\\\\server\\',
      'C:',
      'C:relative',
      '\\Users',
      'relative\\home',
      '.',
      '',
      '"C:\\Program Files\\x"',
      '%USERPROFILE%\\.local\\bin'
    ])
      expect(hasWindowsRoot(path), JSON.stringify(path)).toBe(false)
  })
})

describe('windowsEnv', () => {
  it('reads a variable whatever its letter case', () => {
    expect(windowsEnv({ UserProfile: 'C:\\Profiles\\a' }, 'USERPROFILE')).toBe('C:\\Profiles\\a')
    expect(windowsEnv({ USERPROFILE: 'C:\\Profiles\\a' }, 'userprofile')).toBe('C:\\Profiles\\a')
    expect(windowsEnv({}, 'USERPROFILE')).toBeUndefined()
  })

  it('skips a spelling whose value is undefined, so a copy holding two spellings finds the set one', () => {
    expect(windowsEnv({ USERPROFILE: undefined, UserProfile: 'C:\\Profiles\\a' }, 'USERPROFILE')).toBe('C:\\Profiles\\a')
    expect(windowsEnv({ USERPROFILE: undefined }, 'USERPROFILE')).toBeUndefined()
  })
})

describe('windowsBatchName', () => {
  it('names an exact .cmd or .bat launcher in any letter case, by its last path part', () => {
    for (const file of [
      'opencode.cmd',
      'TOOL.BAT',
      'x.CmD',
      'C:\\npm\\opencode.cmd',
      'C:x.cmd',
      '\\\\srv\\share\\a.bat',
      'C:\\dir\\.cmd' // an empty stem is still a batch name (the refusal names its extension)
    ])
      expect(windowsBatchName(file), file).toBe('exact')
  })

  it('calls a name Windows would open as a batch file under another spelling disguised', () => {
    for (const file of ['x.cmd.', 'x.BAT ', 'x.cmd:stream', 'C:\\work\\file.bat. . ', 'C:x.cmd.'])
      expect(windowsBatchName(file), file).toBe('disguised')
    // Classify the path after trimming trailing separators so a batch launcher cannot be mistaken
    // for a native executable.
    for (const file of ['C:\\dir\\foo.cmd\\', 'C:\\dir\\foo.cmd.\\', 'C:/dir/foo.BAT//', 'foo.cmd\\'])
      expect(windowsBatchName(file), file).toBe('disguised')
  })

  it('is null for every other name, a .ps1 and a folder named like a launcher included', () => {
    for (const file of ['tool', 'tool.exe', 'x.cmd.exe', 'opencode.ps1', 'C:\\a.cmd\\tool', 'ab:x.cmd', ''])
      expect(windowsBatchName(file), file).toBeNull()
  })
})
