import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { win32 } from 'node:path'
import { resolveExecutable, type Probes } from '../sessionhost/launch'
import { findNativeProgram, findWindowsProgram } from './programFinder'

// Windows paths throughout, built with node:path's win32 so this runs on any host.
const HOME = 'C:\\Profiles\\Test User'
const LOCAL_BIN = win32.join(HOME, '.local', 'bin')
const NPM = win32.join(HOME, 'AppData', 'Roaming', 'npm')

// The finder logs a thrown error once; a missing program logs nothing.
let warn: MockInstance<typeof console.warn>
beforeEach(() => {
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

const CMD = 'C:\\WINDOWS\\system32\\cmd.exe'
/** Files and folders that "exist", compared without regard to case as on NTFS; the interpreter always does. */
function probesFor(files: string[], dirs: string[] = [HOME, LOCAL_BIN, NPM]): Probes {
  const fileSet = new Set([...files, CMD].map((f) => f.toLowerCase()))
  const dirSet = new Set(dirs.map((d) => d.toLowerCase()))
  return {
    directory: (p: string) => dirSet.has(p.toLowerCase()),
    executable: (p: string) => fileSet.has(p.toLowerCase())
  }
}
const env = { Path: [LOCAL_BIN, NPM].join(';'), ComSpec: CMD }

describe('findWindowsProgram', () => {
  it('reports a native .exe as installed, at the path resolveExecutable gives a chip launch', () => {
    const probes = probesFor([win32.join(LOCAL_BIN, 'claude.exe')])
    const found = findWindowsProgram('claude', env, HOME, probes)
    expect(found).toEqual({ state: 'installed', path: win32.join(LOCAL_BIN, 'claude.exe') })
    expect(resolveExecutable('claude', HOME, env, 'win32', probes)).toBe(found.state === 'installed' && found.path)
  })

  it('reports a .cmd launcher the session host starts as installed, at the path a chip launch uses', () => {
    // What `npm i -g @openai/codex` leaves: a .cmd, a .ps1 and an extensionless sh script.
    const probes = probesFor([win32.join(NPM, 'codex.cmd'), win32.join(NPM, 'codex.ps1'), win32.join(NPM, 'codex')])
    expect(findWindowsProgram('codex', env, HOME, probes)).toEqual({
      state: 'installed',
      path: win32.join(NPM, 'codex.cmd')
    })
    expect(resolveExecutable('codex', HOME, env, 'win32', probes)).toBe(win32.join(NPM, 'codex.cmd'))
  })

  it('finds a .bat launcher too, and prefers a native program anywhere on the PATH', () => {
    expect(findWindowsProgram('tool', env, HOME, probesFor([win32.join(NPM, 'tool.bat')]))).toEqual({
      state: 'installed',
      path: win32.join(NPM, 'tool.bat')
    })
    // A launcher earlier on the PATH does not hide a native program later on it: chips start the .exe.
    const both = probesFor([win32.join(LOCAL_BIN, 'codex.cmd'), win32.join(NPM, 'codex.exe')])
    expect(findWindowsProgram('codex', env, HOME, both)).toEqual({
      state: 'installed',
      path: win32.join(NPM, 'codex.exe')
    })
  })

  it('keeps the third state for a launcher the host refuses, with the host reason', () => {
    const odd = 'C:\\Tools\\100%done'
    const probes = probesFor([win32.join(odd, 'codex.cmd')], [HOME, odd])
    expect(findWindowsProgram('codex', { Path: odd, ComSpec: CMD }, HOME, probes)).toEqual({
      state: 'launcher',
      path: win32.join(odd, 'codex.cmd'),
      reason: 'its path holds a percent sign (%), which cmd.exe would read differently'
    })
    // No usable command interpreter: the host could not start any launcher, so none reads as installed.
    const codexOnly = probesFor([win32.join(NPM, 'codex.cmd')])
    for (const shell of [{}, { ComSpec: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }])
      expect(findWindowsProgram('codex', { Path: NPM, ...shell }, HOME, codexOnly)).toEqual({
        state: 'launcher',
        path: win32.join(NPM, 'codex.cmd'),
        reason: 'there is no usable command interpreter (ComSpec or SystemRoot naming cmd.exe)'
      })
    // A ComSpec that is no usable cmd.exe falls back to SystemRoot's, as the host does.
    expect(
      findWindowsProgram(
        'codex',
        { Path: NPM, ComSpec: 'C:\\missing\\cmd.exe', SystemRoot: 'C:\\WINDOWS' },
        HOME,
        codexOnly
      )
    ).toEqual({ state: 'installed', path: win32.join(NPM, 'codex.cmd') })
    expect(warn).not.toHaveBeenCalled() // a refusal is a state, not an error
  })

  it('reports missing when nothing of that name is on the PATH (a .ps1 alone does not count)', () => {
    const probes = probesFor([win32.join(NPM, 'opencode.ps1'), win32.join(HOME, 'opencode.exe')])
    expect(findWindowsProgram('opencode', env, HOME, probes)).toEqual({ state: 'missing' })
    expect(findWindowsProgram('opencode', {}, HOME, probes)).toEqual({ state: 'missing' })
    expect(warn).not.toHaveBeenCalled() // not being there is not an error
  })

  it('reads the PATH under its Windows spelling, skips undefined values and refuses names that are not bare', () => {
    const probes = probesFor([win32.join(LOCAL_BIN, 'claude.exe')])
    expect(findWindowsProgram('claude', { PATH: LOCAL_BIN, Other: undefined }, HOME, probes).state).toBe('installed')
    for (const name of ['..\\claude', 'C:claude', 'claude.exe', 'claude.cmd', 'a b', ''])
      expect(findWindowsProgram(name, env, HOME, probes)).toEqual({ state: 'missing' })
  })

  it('reports missing rather than throwing when the working folder does not exist', () => {
    const probes = probesFor([win32.join(NPM, 'codex.cmd')], [LOCAL_BIN, NPM])
    expect(findWindowsProgram('codex', env, HOME, probes)).toEqual({ state: 'missing' })
    expect(warn.mock.calls).toEqual([[`[agents] finder: codex: No such directory: ${HOME}`]])
  })
})

describe('findWindowsProgram', () => {
  it('never throws: an error from the folder or file probes reads as missing', () => {
    const boom = (): boolean => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
    }
    expect(findWindowsProgram('claude', env, HOME, { directory: boom, executable: boom })).toEqual({ state: 'missing' })
    // An error inside the native lookup is logged, not taken for "not found".
    const dirOnly = { directory: (p: string) => p === HOME, executable: boom }
    expect(findWindowsProgram('claude', env, HOME, dirOnly)).toEqual({ state: 'missing' })
    expect(findNativeProgram('gh', env, HOME, { directory: boom, executable: boom })).toBeNull()
    expect(warn.mock.calls).toEqual([
      ['[agents] finder: claude: EACCES: permission denied'],
      ['[agents] finder: claude: EACCES: permission denied'],
      ['[agents] finder: gh: EACCES: permission denied']
    ])
  })

  it('answers for a chip in any folder: empty and relative PATH entries are ignored', () => {
    // Each program sits where the unfiltered lookup would find it from the home folder (relative
    // entries resolve there; \tools and \\server both resolve to a folder on the home drive, C:\tools
    // and C:\server, measured with win32.resolve), so removing the filter would resolve these programs from the wrong directory.
    const probes = probesFor([
      win32.join(HOME, 'claude.exe'),
      win32.join(HOME, 'tools', 'codex.cmd'),
      'C:\\tools\\claude.exe',
      'C:\\tools\\codex.cmd',
      'C:\\server\\claude.exe',
      'C:\\server\\codex.cmd'
    ])
    for (const Path of ['.', '', ';', '.;;tools', 'C:', 'C:tools', '\\tools', '\\\\server'])
      for (const bin of ['claude', 'codex'])
        expect(findWindowsProgram(bin, { Path }, HOME, probes), `${bin} on ${JSON.stringify(Path)}`).toEqual({
          state: 'missing'
        })
    // Rooted entries beside them still count, in their own order.
    const mixed = probesFor([win32.join(LOCAL_BIN, 'claude.exe')])
    expect(findWindowsProgram('claude', { Path: `.;;tools;${LOCAL_BIN}` }, HOME, mixed)).toEqual({
      state: 'installed',
      path: win32.join(LOCAL_BIN, 'claude.exe')
    })
    expect(
      findWindowsProgram(
        'claude',
        { Path: `\\\\server\\share\\bin` },
        HOME,
        probesFor(['\\\\server\\share\\bin\\claude.exe'])
      )
    ).toEqual({ state: 'installed', path: '\\\\server\\share\\bin\\claude.exe' })
  })

  it('filters every spelling of PATH in a plain-object copy', () => {
    const probes = probesFor([win32.join(HOME, 'claude.exe'), win32.join(LOCAL_BIN, 'codex.exe')])
    expect(findWindowsProgram('claude', { Path: '.', PATH: '.' }, HOME, probes)).toEqual({ state: 'missing' })
    expect(findWindowsProgram('codex', { Path: '.', PATH: LOCAL_BIN }, HOME, probes)).toEqual({
      state: 'installed',
      path: win32.join(LOCAL_BIN, 'codex.exe')
    })
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('findNativeProgram', () => {
  it('returns a native program path and treats a launcher as absent, even one a chip can start', () => {
    const probes = probesFor([win32.join(LOCAL_BIN, 'gh.exe'), win32.join(NPM, 'cloudflared.cmd')])
    expect(findNativeProgram('gh', env, HOME, probes)).toBe(win32.join(LOCAL_BIN, 'gh.exe'))
    expect(findWindowsProgram('cloudflared', env, HOME, probes).state).toBe('installed')
    expect(findNativeProgram('cloudflared', env, HOME, probes)).toBeNull()
    expect(findNativeProgram('missing', env, HOME, probes)).toBeNull()
  })
})
