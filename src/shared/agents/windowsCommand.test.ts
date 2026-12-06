import { describe, expect, it } from 'vitest'
import { powershellCallLine, programArgs } from './windowsCommand'

describe('programArgs', () => {
  it('splits a catalog line into the words after its own program', () => {
    expect(programArgs('claude', 'claude')).toEqual([])
    expect(programArgs('codex login', 'codex')).toEqual(['login'])
    expect(programArgs('opencode auth login', 'opencode')).toEqual(['auth', 'login'])
  })
  it('refuses a line for another program, a shell construct or a doubled space', () => {
    expect(programArgs('npx claude', 'claude')).toBeNull()
    expect(programArgs('claude-x login', 'claude')).toBeNull()
    const lines = ['codex login | tee', 'codex  login', 'codex $HOME', 'codex "login"', 'codex login;rm', 'codex ']
    for (const line of lines) expect(programArgs(line, 'codex'), line).toBeNull()
    expect(programArgs('codex 1kb', 'codex')).toBeNull()
  })
})

describe('powershellCallLine', () => {
  it('types the full path with the call operator, quoted, so spaces and .cmd launchers work', () => {
    expect(powershellCallLine('C:\\Profiles\\Test User\\.local\\bin\\claude.exe', [])).toBe(
      '& "C:\\Profiles\\Test User\\.local\\bin\\claude.exe"'
    )
    expect(powershellCallLine('C:\\Profiles\\me\\AppData\\Roaming\\npm\\codex.cmd', ['login'])).toBe(
      '& "C:\\Profiles\\me\\AppData\\Roaming\\npm\\codex.cmd" login'
    )
    expect(powershellCallLine('\\\\server\\share\\tools\\opencode.exe', ['auth', 'login'])).toBe(
      '& "\\\\server\\share\\tools\\opencode.exe" auth login'
    )
    // PowerShell 5.1 preserves these characters in a quoted executable or launcher path and passes
    // the arguments intact.
    const measured = ['Program Files (x86)', 'with space', 'a!b', "it's", 'Jos\u00e9']
    measured.push('a;b', 'a,b', 'a=b', 'a@b', 'a&b', 'a^b')
    for (const folder of measured)
      expect(powershellCallLine(`C:\\Tools\\${folder}\\tool.cmd`, ['login']), folder).toBe(
        `& "C:\\Tools\\${folder}\\tool.cmd" login`
      )
  })
  it('refuses a path holding a double quote, a backtick, a dollar sign or a line break', () => {
    for (const bad of [
      'C:\\a"b\\x.exe',
      'C:\\a`b\\x.exe',
      'C:\\$Recycle\\x.exe',
      'C:\\a\nb\\x.exe',
      'C:\\a\rb\\x.exe',
      'C:\\a\tb\\x.exe',
      'C:\\a\u201cb\\x.exe',
      'C:\\a\u201db\\x.exe',
      'C:\\a\u201eb\\x.exe'
    ])
      expect(powershellCallLine(bad, ['login']), JSON.stringify(bad)).toBeNull()
  })
  it('refuses wildcard characters and %, measured to start another program or nothing', () => {
    // bin[1] beside bin1 ran bin1's program; 100%OS%done ran nothing.
    for (const bad of [
      'C:\\Tools\\bin[1]\\tool.cmd',
      'C:\\Tools\\v[1\\claude.exe',
      'C:\\Tools\\a]b\\claude.exe',
      'C:\\Tools\\*\\claude.exe',
      'C:\\Tools\\a?b\\claude.exe',
      'C:\\Tools\\100%OS%done\\tool.cmd',
      'C:\\Tools\\100%done\\claude.exe'
    ])
      expect(powershellCallLine(bad, ['login']), bad).toBeNull()
  })
  it('refuses device paths, a share-less UNC name, a trailing separator, space or dot, and C1 controls', () => {
    for (const bad of [
      '\\\\?\\C:\\bin\\claude.exe',
      '\\\\.\\C:\\bin\\claude.exe',
      '\\\\server',
      '\\\\server\\',
      'C:\\Profiles\\me\\bin\\',
      'C:\\Profiles\\me\\claude.exe ',
      'C:\\Profiles\\me\\claude.exe.',
      'C:\\Profiles\\me\\\u009b31m\\claude.exe',
      'C:\\Profiles\\me\\\u0085\\claude.exe',
      'C:\\Profiles\\me\\\u007f\\claude.exe'
    ])
      expect(powershellCallLine(bad, []), JSON.stringify(bad)).toBeNull()
  })
  it('refuses a bare share root and any forward slash, since only backslash paths were measured', () => {
    for (const bad of [
      '\\\\server\\share',
      '\\\\..\\share\\claude.exe',
      '\\\\server\\..\\claude.exe',
      'C:/Tools/codex.cmd',
      'C:\\Tools/codex.cmd',
      '//server/share/bin/claude.exe',
      '\\\\server/share\\claude.exe'
    ])
      expect(powershellCallLine(bad, ['login']), bad).toBeNull()
    // A program inside a share is still typed.
    expect(powershellCallLine('\\\\server\\share\\claude.exe', [])).toBe('& "\\\\server\\share\\claude.exe"')
  })
  it('refuses a relative or rootless path and an argument that is not a plain word', () => {
    for (const path of ['codex.exe', '.\\codex.exe', '\\codex.exe', 'C:codex.exe', '/usr/bin/codex', ''])
      expect(powershellCallLine(path, []), path).toBeNull()
    expect(powershellCallLine('C:\\x\\codex.exe', ['login; rm'])).toBeNull()
    expect(powershellCallLine('C:\\x\\codex.exe', ['$x'])).toBeNull()
    // A word starting with a digit can be read as a PowerShell number and reach the program rewritten.
    for (const word of ['0x10', '1kb', '1e3', '1e-2', '1.00', '01', '1l', '1d', '-v'])
      expect(powershellCallLine('C:\\x\\codex.exe', [word]), word).toBeNull()
  })
})
