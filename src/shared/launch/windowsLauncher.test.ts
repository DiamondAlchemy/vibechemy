import { describe, expect, it } from 'vitest'
import {
  findLauncherRefusal,
  LAUNCHER_LINE_LIMIT,
  launcherRefusalMessage,
  launcherRefusedCharacter,
  launcherStaticRefusal,
  NO_INTERPRETER_REASON
} from './windowsLauncher'

const NPM = 'C:\\Profiles\\Test User\\AppData\\Roaming\\npm\\opencode.cmd'
const AMPERSAND =
  'its path holds an ampersand (&), and a launcher that reads its own folder unquoted (as npm writes them) would run the rest of the path as a command'

// The one copy of the launcher rule that needs no filesystem.
describe('the static launcher rule', () => {
  it('names the class of the first refused character, never the text', () => {
    expect(launcherRefusedCharacter('plain words & (x86) caf\u00e9')).toBeNull()
    expect(launcherRefusedCharacter('a^b%c')).toBe('a percent sign (%)') // the list order decides
    expect(launcherRefusedCharacter('line\r\nbreak')).toBe('a line break')
  })

  it('checks the path first, then each argument, naming the part and the position', () => {
    expect(launcherStaticRefusal('C:\\a\\x.cmd', ['ok', 'fine'], true)).toBeNull()
    expect(launcherStaticRefusal('C:\\100%\\x.cmd', ['a!b'], true)).toEqual({
      field: 'file',
      reason: 'its path holds a percent sign (%), which cmd.exe would read differently'
    })
    expect(launcherStaticRefusal('C:\\a\\x.cmd', ['ok', 'ok', 'say "hi"'], true)).toEqual({
      field: 'args',
      reason: 'argument 3 holds a double quote ("), which cmd.exe would read differently'
    })
  })

  it('refuses an ampersand in the path only, never in an argument', () => {
    expect(launcherStaticRefusal('C:\\Profiles\\R&D\\AppData\\Roaming\\npm\\opencode.cmd', [], true)).toEqual({
      field: 'file',
      reason: AMPERSAND
    })
    expect(launcherStaticRefusal(NPM, ['a&b', '&'], true)).toBeNull()
    expect(launcherRefusedCharacter('a&b')).toBeNull() // not an argument rule
  })

  it('judges the root and the length of a resolved path; for a name as typed, only a device prefix', () => {
    const root = { field: 'file', reason: 'its path does not start with a drive letter or a network share' }
    for (const device of ['\\\\?\\C:\\dir\\x.cmd', '\\\\.\\C:\\dir\\x.cmd', '//?/C:/dir/x.cmd', '//./C:/dir/x.cmd'])
      for (const resolved of [true, false]) expect(launcherStaticRefusal(device, [], resolved), device).toEqual(root)
    expect(launcherStaticRefusal('\\\\server.cmd', [], true)).toEqual(root)
    for (const typed of ['opencode.cmd', '.\\tools\\x.cmd', '\\\\server\\share\\x.cmd'])
      expect(launcherStaticRefusal(typed, [], false), typed).toBeNull()
    // The text after /c is `""<path>" "<argument>""`: the path, the argument and 7 quote marks and spaces.
    const exact = 'x'.repeat(LAUNCHER_LINE_LIMIT - NPM.length - 7)
    expect(launcherStaticRefusal(NPM, [exact], true)).toBeNull()
    expect(launcherStaticRefusal(NPM, [exact + 'y'], true)).toEqual({
      field: 'args',
      reason: 'the command line is too long for a launcher (more than 7000 characters after /c)'
    })
    expect(launcherStaticRefusal('opencode.cmd', ['x'.repeat(LAUNCHER_LINE_LIMIT)], false)).toBeNull()
  })

  it('builds the sentence with the extension in lower case, an empty stem and a trailing separator included', () => {
    expect(launcherRefusalMessage('C:\\npm\\OPENCODE.CMD', 'r')).toBe('Cannot start the .cmd launcher: r')
    expect(launcherRefusalMessage('C:\\dir\\.bat', 'r')).toBe('Cannot start the .bat launcher: r')
    expect(launcherRefusalMessage('opencode.cmd\\', 'r')).toBe('Cannot start the .cmd launcher: r')
    expect(launcherRefusalMessage('tool', 'r')).toBe('Cannot start the launcher: r')
  })
})

describe('findLauncherRefusal: only the host sentence, at the start of the message', () => {
  const percent = launcherRefusalMessage(NPM, launcherStaticRefusal(NPM, ['-m', '50%'], true)!.reason)

  it('finds every reason the host gives, bare, after Error: and after the app prefix', () => {
    const reasons = [
      launcherStaticRefusal('C:\\a^b\\x.cmd', [], true)!.reason,
      launcherStaticRefusal(NPM, ['x\ny'], true)!.reason,
      AMPERSAND,
      launcherStaticRefusal('\\\\?\\C:\\x.cmd', [], true)!.reason,
      launcherStaticRefusal(NPM, ['x'.repeat(LAUNCHER_LINE_LIMIT)], true)!.reason,
      NO_INTERPRETER_REASON
    ]
    for (const reason of reasons) {
      const sentence = launcherRefusalMessage('C:\\npm\\tool.bat', reason)
      for (const prefix of [
        '',
        'Error: ',
        'LauncherRefusal: ', // String() of the host's own error class, for an in-process caller
        'Error: Unsupported host launch: ',
        'Unsupported host launch: '
      ])
        expect(findLauncherRefusal(prefix + sentence), prefix + reason).toBe(sentence)
    }
  })

  it('stops at the end of its clause, before a joined blocker or a line of startup output', () => {
    const joined = `Error: Unsupported host launch: ${percent}; Invalid environment variable name "BAD=KEY" (empty or contains "=").`
    expect(findLauncherRefusal(joined)).toBe(percent)
    expect(findLauncherRefusal(`Error: ${percent}\nwhatever the program printed`)).toBe(percent)
  })

  it('never matches the words printed by a program, later in a message, without .cmd or .bat, or with another clause', () => {
    for (const text of [
      `Error: Process exited during startup\n${percent}`, // a program's startup output on any platform
      `StartupExitError: pane died\nCannot start the launcher: missing config /home/someone/secret`,
      `Error: Unsupported host launch: Invalid environment variable name "BAD=KEY" (empty or contains "=").; ${percent}`,
      `Error: boom ${percent}`,
      'Error: Cannot start the launcher: its path does not start with a drive letter or a network share',
      'Error: Cannot start the .cmd launcher: missing config /home/someone/secret',
      `Error: ${percent} and more words`,
      'Program not found: opencode'
    ])
      expect(findLauncherRefusal(text), text).toBeNull()
  })
})
