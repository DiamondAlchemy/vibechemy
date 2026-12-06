import { describe, expect, it, vi } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commandInterpreter,
  filesystem,
  isLauncherScript,
  launcherCommand,
  LAUNCHER_LINE_LIMIT,
  LauncherRefusal,
  resolveExecutable,
  searchPath,
  windowsArguments,
  type Probes
} from './launch'

it('resolves the effective PATH relative to the program cwd and skips non-executable candidates', () => {
  const probes = { directory: (p: string) => p === '/work', executable: (p: string) => p === '/work/tools/app' }
  expect(resolveExecutable('app', '/work', { PATH: '/other:tools' }, 'linux', probes)).toBe('/work/tools/app')
  expect(resolveExecutable('./tools/app', '/work', {}, 'linux', probes)).toBe('/work/tools/app')
  expect(() => resolveExecutable('app', '/work', {}, 'linux', probes)).toThrow('Program not found: app')
})
it.skipIf(process.platform === 'win32')('refuses a non-executable file on the real filesystem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mode-'))
  try {
    const file = join(dir, 'tool')
    writeFileSync(file, '')
    chmodSync(file, 0o644)
    expect(() => resolveExecutable('./tool', dir, {}, process.platform, filesystem)).toThrow(
      'Program not found: ./tool'
    )
    chmodSync(file, 0o755)
    expect(resolveExecutable('./tool', dir, {}, process.platform, filesystem)).toBe(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('refuses a bare extensionless Windows executable even when present in PATH', () => {
  const probes = { directory: () => true, executable: (p: string) => p === 'C:\\bin\\tool' }
  expect(() => resolveExecutable('tool', 'C:\\work', { Path: 'C:\\bin' }, 'win32', probes)).toThrow(
    'Program not found: tool'
  )
})

it('can search a drive-relative Windows Path without consulting process.cwd', () => {
  // Pick a drive with no per-drive environment directory in this test process.
  const drive = Array.from('DEFGHIJKLMNOPQRSTUVWXYZ').find((letter) => !process.env['=' + letter + ':']) + ':'
  const expected = drive + '\\tools\\app.exe'
  const probes = { directory: () => true, executable: (path: string) => path === expected }
  const cwd = vi.spyOn(process, 'cwd').mockImplementation(() => {
    throw new Error('uv_cwd')
  })
  try {
    expect(resolveExecutable('app', 'C:\\home', { Path: drive + 'tools' }, 'win32', probes)).toBe(expected)
  } finally {
    cwd.mockRestore()
  }
})

it('resolves only Windows executable extensions on the effective Path', () => {
  const probes = { directory: () => true, executable: (p: string) => p === 'C:\\bin\\tool.com' }
  expect(resolveExecutable('tool', 'C:\\work', { Path: 'C:\\bin' }, 'win32', probes)).toBe('C:\\bin\\tool.com')
  for (const name of ['file.cmd.', 'file.BAT ', 'file.cmd:stream', 'C:\\work\\file.bat. . '])
    expect(() => resolveExecutable(name, 'C:\\work', {}, 'win32', probes)).toThrow(/batch/i)
})

it('exposes the PATH walk for a list of names, applying no extension rule of its own', () => {
  const probes = { directory: () => true, executable: (p: string) => /^C:\\[bc]\\tool\.cmd$/.test(p) }
  const env = { Path: 'C:\\a;C:\\b;C:\\c' }
  expect(searchPath('tool', ['tool.cmd', 'tool.bat'], 'C:\\work', env, 'win32', probes)).toBe('C:\\b\\tool.cmd')
  expect(searchPath('tool', ['tool.cmd'], 'C:\\work', {}, 'win32', probes)).toBeUndefined()
  const posix = { directory: () => true, executable: (p: string) => p === '/work/tools/app' }
  expect(searchPath('app', ['app'], '/work', { PATH: '/other:tools' }, 'linux', posix)).toBe('/work/tools/app')
})

// Launcher scripts: which file a Windows launch starts, then how a .cmd or .bat starts.
const files = (...paths: string[]): { directory: () => boolean; executable: (p: string) => boolean } => {
  const set = new Set(paths.map((p) => p.toLowerCase()))
  return { directory: () => true, executable: (p) => set.has(p.toLowerCase()) }
}
const PATH3 = { Path: 'C:\\a;C:\\b;C:\\c' }

describe('resolveExecutable with launcher scripts on Windows', () => {
  it('lets a native program anywhere on the PATH win over a launcher in an earlier folder', () => {
    expect(resolveExecutable('tool', 'C:\\work', PATH3, 'win32', files('C:\\a\\tool.cmd', 'C:\\c\\tool.exe'))).toBe(
      'C:\\c\\tool.exe'
    )
    expect(resolveExecutable('tool', 'C:\\work', PATH3, 'win32', files('C:\\a\\tool.bat', 'C:\\b\\tool.com'))).toBe(
      'C:\\b\\tool.com'
    )
  })

  it('finds a launcher when no native program of that name exists, in PATH order', () => {
    expect(resolveExecutable('tool', 'C:\\work', PATH3, 'win32', files('C:\\b\\tool.cmd', 'C:\\c\\tool.cmd'))).toBe(
      'C:\\b\\tool.cmd'
    )
    // Folder order first, as for .exe and .com: a .bat in an earlier folder beats a .cmd in a later one.
    expect(resolveExecutable('tool', 'C:\\work', PATH3, 'win32', files('C:\\a\\tool.bat', 'C:\\b\\tool.cmd'))).toBe(
      'C:\\a\\tool.bat'
    )
  })

  it('looks for .cmd before .bat in the same folder', () => {
    expect(resolveExecutable('tool', 'C:\\work', PATH3, 'win32', files('C:\\b\\tool.bat', 'C:\\b\\tool.cmd'))).toBe(
      'C:\\b\\tool.cmd'
    )
  })

  it('accepts an explicit .cmd or .bat name, on the PATH or as a path, in any letter case', () => {
    const probes = files('C:\\b\\tool.cmd', 'C:\\work\\run.BAT', 'C:\\b\\only.cmd.exe')
    expect(resolveExecutable('tool.cmd', 'C:\\work', PATH3, 'win32', probes)).toBe('C:\\b\\tool.cmd')
    expect(resolveExecutable('TOOL.CMD', 'C:\\work', PATH3, 'win32', probes)).toBe('C:\\b\\TOOL.CMD')
    expect(resolveExecutable('C:\\work\\run.BAT', 'C:\\other', PATH3, 'win32', probes)).toBe('C:\\work\\run.BAT')
    expect(resolveExecutable('.\\run.bat', 'C:\\work', PATH3, 'win32', probes)).toBe('C:\\work\\run.bat')
    // An explicit .cmd is looked up as given: no .exe is appended to it.
    expect(() => resolveExecutable('only.cmd', 'C:\\work', PATH3, 'win32', probes)).toThrow(
      'Program not found: only.cmd'
    )
  })

  it('never starts a .ps1, an extensionless file or a launcher on macOS and Linux', () => {
    const probes = files('C:\\b\\tool.ps1', 'C:\\b\\tool')
    expect(() => resolveExecutable('tool', 'C:\\work', PATH3, 'win32', probes)).toThrow('Program not found: tool')
    const posix = { directory: () => true, executable: (p: string) => p === '/bin/tool.cmd' }
    expect(() => resolveExecutable('tool', '/work', { PATH: '/bin' }, 'linux', posix)).toThrow(
      'Program not found: tool'
    )
  })

  it('keeps every existing refusal and the rooted-or-relative PATH rules', () => {
    for (const name of ['tool.cmd.', 'tool.BAT ', 'tool.cmd:stream', 'C:\\b\\tool.cmd\\', 'C:\\b\\tool.cmd.\\'])
      expect(() => resolveExecutable(name, 'C:\\work', PATH3, 'win32', files('C:\\b\\tool.cmd'))).toThrow(/batch/i)
    expect(() =>
      resolveExecutable('tool', 'C:\\absent', PATH3, 'win32', { ...files(), directory: () => false })
    ).toThrow('No such directory: C:\\absent')
    // A relative PATH entry resolves against the launch folder, for launchers as for native programs.
    expect(resolveExecutable('tool', 'C:\\work', { Path: 'bin' }, 'win32', files('C:\\work\\bin\\tool.cmd'))).toBe(
      'C:\\work\\bin\\tool.cmd'
    )
  })

  it('marks only an exactly named .cmd or .bat as a launcher script', () => {
    for (const path of ['C:\\b\\tool.cmd', 'C:\\b\\TOOL.BAT']) expect(isLauncherScript(path), path).toBe(true)
    for (const path of ['C:\\b\\tool.exe', 'C:\\b\\tool.com', 'C:\\b\\tool.cmd.exe', 'C:\\b\\tool.ps1'])
      expect(isLauncherScript(path), path).toBe(false)
  })
})

const CMD = 'C:\\WINDOWS\\system32\\cmd.exe'
const NPM_CMD = 'C:\\Profiles\\Test User\\AppData\\Roaming\\npm\\opencode.cmd'

describe('launcherCommand', () => {
  it('builds one verbatim interpreter line, each argument quoted by the host rule', () => {
    expect(launcherCommand(NPM_CMD, ['two words', 'paren(s)', 'trailing\\', '-m', ''], CMD)).toEqual({
      file: CMD,
      args: ['/d', '/s', '/c', `""${NPM_CMD}" "two words" "paren(s)" "trailing\\\\" "-m" """`]
    })
  })

  it('passes no argument for an empty list', () => {
    expect(launcherCommand(NPM_CMD, [], CMD)).toEqual({
      file: CMD,
      args: ['/d', '/s', '/c', `""${NPM_CMD}""`]
    })
  })

  it('passes everything else through, quoted: spaces, parentheses, & | < > and non-ASCII letters', () => {
    const args = ['a&b', 'x|y', '<in>', '(x86)', 'caf\u00e9', "it's", '$HOME', 'a,b;c=d', '@{}[]~`']
    expect(launcherCommand(NPM_CMD, args, CMD).args[3]).toBe(`""${NPM_CMD}" ${windowsArguments(args)}"`)
  })

  const refused: Array<[string, string]> = [
    ['"', 'a double quote (")'],
    ['%', 'a percent sign (%)'],
    ['!', 'an exclamation mark (!)'],
    ['^', 'a caret (^)'],
    ['\n', 'a line break'],
    ['\r', 'a line break'],
    ['\t', 'a control character'],
    ['\u0000', 'a control character'],
    ['\u001b', 'a control character'],
    ['\u007f', 'a control character'],
    ['\u0085', 'a control character']
  ]

  /** The refusal `attempt` throws; it fails the test when nothing is thrown. */
  const refusalOf = (attempt: () => unknown): LauncherRefusal => {
    try {
      attempt()
    } catch (error) {
      expect(error).toBeInstanceOf(LauncherRefusal)
      return error as LauncherRefusal
    }
    throw new Error('expected a LauncherRefusal, and nothing was thrown')
  }

  it.each(refused)('refuses %j in an argument, naming its position and class, never its text', (ch, words) => {
    const error = refusalOf(() => launcherCommand(NPM_CMD, ['ok', `SECRET${ch}VALUE`], CMD))
    expect(error.message).toBe(
      `Cannot start the .cmd launcher: argument 2 holds ${words}, which cmd.exe would read differently`
    )
    expect(error.reason).toBe(`argument 2 holds ${words}, which cmd.exe would read differently`)
    expect(error.message).not.toContain('SECRET')
  })

  it.each(refused)('refuses %j in the launcher path, never echoing the path', (ch, words) => {
    const error = refusalOf(() => launcherCommand(`C:\\odd${ch}dir\\tool.bat`, [], CMD))
    expect(error.message).toBe(
      `Cannot start the .bat launcher: its path holds ${words}, which cmd.exe would read differently`
    )
    expect(error.message).not.toContain('odd')
  })

  it('refuses an ampersand in the launcher path, and passes one in an argument', () => {
    expect(refusalOf(() => launcherCommand('C:\\Profiles\\R&D\\npm\\opencode.cmd', [], CMD)).message).toBe(
      'Cannot start the .cmd launcher: its path holds an ampersand (&), and a launcher that reads its own folder unquoted (as npm writes them) would run the rest of the path as a command'
    )
    expect(launcherCommand(NPM_CMD, ['a&b', '&'], CMD).args[3]).toBe(`""${NPM_CMD}" "a&b" "&""`)
  })

  it('refuses a path with no drive or network share at its start, such as a device path', () => {
    for (const path of ['\\\\?\\C:\\dir\\tool.cmd', '\\\\.\\C:\\dir\\tool.cmd', '\\\\server.cmd'])
      expect(refusalOf(() => launcherCommand(path, [], CMD)).message, path).toBe(
        'Cannot start the .cmd launcher: its path does not start with a drive letter or a network share'
      )
    expect(launcherCommand('\\\\server\\share\\npm\\tool.cmd', [], CMD).file).toBe(CMD)
  })

  it('names the extension of a launcher whose name is only .cmd, never a blank one', () => {
    expect(refusalOf(() => launcherCommand('C:\\dir\\.cmd', ['50%'], CMD)).message).toBe(
      'Cannot start the .cmd launcher: argument 1 holds a percent sign (%), which cmd.exe would read differently'
    )
  })

  it(`refuses a line longer than ${LAUNCHER_LINE_LIMIT} characters after /c, with no text from it`, () => {
    // The text after /c is `""<path>" "<argument>""`: the path, the argument and 7 quote marks and spaces.
    const exact = 'x'.repeat(LAUNCHER_LINE_LIMIT - NPM_CMD.length - 7)
    expect(launcherCommand(NPM_CMD, [exact], CMD).args[3]).toHaveLength(LAUNCHER_LINE_LIMIT)
    const error = refusalOf(() => launcherCommand(NPM_CMD, [exact + 'y'], CMD))
    expect(error.message).toBe(
      'Cannot start the .cmd launcher: the command line is too long for a launcher (more than 7000 characters after /c)'
    )
    expect(error.message).not.toContain('xx')
    // The quoted length counts: a trailing backslash is doubled inside the quotes.
    expect(() => launcherCommand(NPM_CMD, [exact.slice(1) + '\\'], CMD)).toThrow(LauncherRefusal)
  })

  it('refuses when there is no usable command interpreter', () => {
    expect(refusalOf(() => launcherCommand(NPM_CMD, [], null)).message).toBe(
      'Cannot start the .cmd launcher: there is no usable command interpreter (ComSpec or SystemRoot naming cmd.exe)'
    )
  })
})

describe('commandInterpreter', () => {
  const ALL: Probes = { directory: () => true, executable: () => true }
  const only = (...paths: string[]): Probes => ({
    directory: () => true,
    executable: (p: string) => paths.some((q) => q.toLowerCase() === p.toLowerCase())
  })

  it('takes ComSpec when it names an existing cmd.exe on a drive, in any letter case', () => {
    expect(commandInterpreter({ ComSpec: CMD }, ALL)).toBe(CMD)
    expect(commandInterpreter({ comspec: 'D:\\Win\\SYSTEM32\\CMD.EXE' }, ALL)).toBe('D:\\Win\\SYSTEM32\\CMD.EXE')
    expect(commandInterpreter({ COMSPEC: 'C:/Windows/System32/cmd.exe' }, ALL)).toBe('C:/Windows/System32/cmd.exe')
  })

  it('falls back to SystemRoot\\System32\\cmd.exe for any unusable ComSpec, under the same checks', () => {
    const fallback = 'D:\\Win\\System32\\cmd.exe'
    for (const comspec of [
      undefined,
      'cmd.exe',
      '\\\\attacker\\share\\cmd.exe', // a network share
      '\\\\?\\C:\\Windows\\System32\\cmd.exe', // a device path
      'C:cmd.exe',
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', // not cmd.exe
      'C:\\tools\\fake.cmd',
      'C:\\tools\\cmd.exe.exe',
      'C:\\My Tools\\cmd.exe', // white space: node-pty would not quote it
      'C:\\100%\\cmd.exe', // a refused character
      'C:\\missing\\cmd.exe' // no such file
    ])
      expect(commandInterpreter({ ComSpec: comspec, SystemRoot: 'D:\\Win' }, only(fallback)), String(comspec)).toBe(
        fallback
      )
  })

  it('is null when neither is usable, a network or relative SystemRoot included', () => {
    for (const root of [undefined, '\\\\attacker\\share', 'C:relative', 'Win', 'C:\\My Windows', 'C:\\Win^dows'])
      expect(commandInterpreter({ ComSpec: 'cmd.exe', SystemRoot: root }, ALL), String(root)).toBeNull()
    expect(commandInterpreter({ ComSpec: CMD, SystemRoot: 'C:\\WINDOWS' }, only())).toBeNull() // no such file
  })
})

it('quotes empty arguments, spaces, tabs, literal quotes and trailing backslashes for MSVCRT', () => {
  expect(windowsArguments(['', 'two words', 'a\tb', '"one two"', 'has space\\', 'a\\"b'])).toBe(
    '"" "two words" "a\tb" "\\"one two\\"" "has space\\\\" "a\\\\\\"b"'
  )
})
