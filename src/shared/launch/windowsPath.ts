/**
 * Windows path and environment rules shared by the boot PATH repair, the program finder and the
 * Agents page probe. Pure and Node-free, so main and shared code compose from
 * this one copy instead of each writing its own root test.
 */

/**
 * True for a path with a full Windows root: a drive (`C:\...`) or a UNC root that names both a
 * server and a share (`\\server\share...`). False for a device path (`\\?\`, `\\.\`), a
 * drive-relative path (`C:x`), a rootless path (`\x`), a share-less UNC name (`\\server`), a UNC
 * server or share that is `.` or `..`, a mixed-slash UNC prefix (`/\` or `\/`) and anything
 * relative. Either slash counts as a separator after the prefix, as it does for Windows itself.
 */
export function hasWindowsRoot(path: string): boolean {
  if (/^[A-Za-z]:[\\/]/.test(path)) return true
  const unc = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/.exec(path)
  if (unc === null) return false
  const [, server, share] = unc
  return !['?', '.', '..'].includes(server) && !['.', '..'].includes(share)
}

/**
 * How a program name spells a Windows batch file (`.cmd` or `.bat`), judged on its last path part
 * once any trailing separator is dropped. `exact`: the name ends in exactly `.cmd` or `.bat`, names
 * no stream and has no trailing separator; the session host starts such a launcher through the
 * command interpreter. `disguised`: Windows drops a stream suffix and trailing dots and spaces when
 * it opens a file, so `x.cmd.`, `x.bat `, `x.cmd:stream`, and a batch name followed by a separator
 * (`x.cmd\`, `x.cmd.\`) reach or name a batch file under a spelling that does not say so; refused
 * everywhere, as every batch name was before launchers were started. Null for anything else. One
 * rule for the host's own check (sessionhost/launch.ts) and the app's launch conversion
 * (hostLaunch.ts).
 */
export function windowsBatchName(file: string): 'exact' | 'disguised' | null {
  const trimmed = file.replace(/[\\/]+$/, '')
  const last =
    trimmed
      .replace(/^[A-Za-z]:/, '')
      .split(/[\\/]/)
      .pop() ?? ''
  if (trimmed === file && /^[^:]*\.(bat|cmd)$/i.test(last)) return 'exact'
  return /\.(bat|cmd)$/i.test(last.split(':')[0].replace(/[. ]+$/, '')) ? 'disguised' : null
}

/**
 * An environment variable read whatever its letter case, as Windows treats the names. A key whose
 * value is undefined is skipped, so a plain-object copy holding two spellings still finds the set one.
 */
export function windowsEnv(env: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const upper = name.toUpperCase()
  const key = Object.keys(env).find((k) => k.toUpperCase() === upper && env[k] !== undefined)
  return key === undefined ? undefined : env[key]
}
