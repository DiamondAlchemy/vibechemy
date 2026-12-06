import { pathKey } from './pathKey'
import { windowsBatchName, windowsEnv } from '../../shared/launch/windowsPath'
import {
  launcherLine,
  launcherRefusalMessage,
  launcherRefusedCharacter,
  launcherStaticRefusal,
  NO_INTERPRETER_REASON
} from '../../shared/launch/windowsLauncher'
import { homedir } from 'node:os'
import { isAbsolute, parse, posix, win32 } from 'node:path'
import { accessSync, constants, statSync } from 'node:fs'

export interface Probes {
  directory(path: string): boolean
  executable(path: string, windows: boolean): boolean
}
export const filesystem: Probes = {
  directory: (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true,
  executable(path, windows) {
    try {
      if (!statSync(path).isFile()) return false
      if (!windows) accessSync(path, constants.X_OK)
      return true
    } catch {
      return false
    }
  }
}
export function hostWorkingDirectory(): string {
  try {
    const home = homedir()
    if (isAbsolute(home) && filesystem.directory(home)) {
      accessSync(home, constants.X_OK)
      return home
    }
  } catch {
    // A missing or inaccessible profile must not prevent the host from starting.
  }
  return parse(process.execPath).root
}

export function resolveLaunchPath(base: string, path: string, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return posix.resolve(base, path)
  // For D:relative with a base on C:, win32.resolve normally consults process.cwd().
  // Supply the per-drive directory (or its root) explicitly.
  const drive = /^[a-z]:(?![\\/])/i.exec(path)?.[0].toUpperCase()
  if (drive && drive !== base.slice(0, 2).toUpperCase()) {
    const saved = process.env['=' + drive]
    base = saved && win32.isAbsolute(saved) && saved.slice(0, 2).toUpperCase() === drive ? saved : drive + '\\'
  }
  return win32.resolve(base, path)
}

export function checkExecutable(file: string, platform: NodeJS.Platform): void {
  if (platform === 'win32' && windowsBatchName(file) === 'disguised')
    throw new Error(
      'Windows batch files (.cmd and .bat) must be named exactly, with no stream, trailing dot or space, or trailing separator'
    )
}

/**
 * True for a `.cmd` or `.bat` launcher named exactly. A resolved program of this kind is started
 * only through the command interpreter (launcherCommand); every other program starts directly.
 */
export function isLauncherScript(path: string): boolean {
  return windowsBatchName(path) === 'exact'
}

/**
 * The program a launch starts. On Windows a name with an explicit `.exe`, `.com`, `.cmd` or `.bat`
 * is looked up as given. A bare name is looked up as `<name>.exe`, then `<name>.com`, folder by
 * folder along the whole effective PATH, exactly as before launchers were started; only when no
 * native program of that name is anywhere on it, as `<name>.cmd`, then `<name>.bat`, along the same
 * PATH (what npm and Cursor's installer leave). A `.ps1` is never a candidate.
 */
export function resolveExecutable(
  file: string,
  cwd: string,
  env: Record<string, string>,
  platform: NodeJS.Platform,
  fs: Probes
): string {
  const windows = platform === 'win32'
  if (!fs.directory(cwd)) throw new Error('No such directory: ' + cwd)
  checkExecutable(file, platform)
  const bare = windows && !/\.(exe|com|bat|cmd)$/i.test(file)
  const names = bare ? [file + '.exe', file + '.com'] : [file]
  const found =
    searchPath(file, names, cwd, env, platform, fs) ??
    (bare ? searchPath(file, [file + '.cmd', file + '.bat'], cwd, env, platform, fs) : undefined)
  if (found !== undefined) return found
  throw new Error('Program not found: ' + file)
}

/**
 * The search behind resolveExecutable: the first of `names` the probes accept, folder by folder
 * along the effective PATH (or in `cwd` alone when `file` names a folder). It applies no
 * extension rule of its own.
 */
export function searchPath(
  file: string,
  names: readonly string[],
  cwd: string,
  env: Record<string, string>,
  platform: NodeJS.Platform,
  fs: Probes
): string | undefined {
  const windows = platform === 'win32'
  const paths = windows ? win32 : posix
  const explicit = windows ? /[\\/]/.test(file) || /^[a-z]:/i.test(file) : file.includes('/')
  const key = pathKey(Object.keys(env), platform)
  const directories = explicit ? [cwd] : ((key ? env[key]?.split(paths.delimiter) : undefined) ?? [])
  for (const folder of directories) {
    const directory = resolveLaunchPath(cwd, folder, platform)
    for (const name of names) {
      const candidate = resolveLaunchPath(directory, name, platform)
      if (windows && win32.basename(candidate).includes(':')) continue
      if (fs.executable(candidate, windows)) return candidate
    }
  }
  return undefined
}

// The line builder and the static launcher rule live in shared code, one copy for the app and here.
export { LAUNCHER_LINE_LIMIT, launcherLine, windowsArguments } from '../../shared/launch/windowsLauncher'

/**
 * The command interpreter that starts a `.cmd` or `.bat` launcher, chosen from the environment of
 * the process that starts it: the session host's own (terminal.ts), or the app's for the Agents
 * probe; never from a launch's `env` or `unsetEnv`, which reach only the pane's program.
 * `%ComSpec%` when it is a usable cmd.exe, else `%SystemRoot%\System32\cmd.exe` under the same
 * checks: a drive root (no network share, no device path), a last part that is `cmd.exe` in any
 * letter case, no character a launcher line refuses, no white space (the Agents probe runs it with
 * execFile and windowsVerbatimArguments, which leaves the program unquoted on the command line;
 * node-pty itself quotes it) and a file that `probes` finds. Null when neither is.
 */
export function commandInterpreter(env: Record<string, string | undefined>, probes: Probes): string | null {
  const usable = (path: string | undefined): path is string =>
    path !== undefined &&
    /^[A-Za-z]:[\\/]/.test(path) &&
    /^cmd\.exe$/i.test(path.split(/[\\/]/).pop() ?? '') &&
    launcherRefusedCharacter(path) === null &&
    !/\s/.test(path) &&
    probes.executable(path, true)
  const comspec = windowsEnv(env, 'COMSPEC')
  if (usable(comspec)) return comspec
  const root = windowsEnv(env, 'SYSTEMROOT')
  const fallback = root === undefined ? undefined : win32.join(root, 'System32', 'cmd.exe')
  return usable(fallback) ? fallback : null
}

/**
 * Why the session host will not start a launcher: `reason` is one plain clause for the Agents
 * card; the message is the whole sentence a failed pane start reports (launcherRefusalMessage).
 */
export class LauncherRefusal extends Error {
  constructor(
    path: string,
    readonly reason: string
  ) {
    super(launcherRefusalMessage(path, reason))
    this.name = 'LauncherRefusal'
  }
}

/**
 * How a `.cmd` or `.bat` launcher is started, the one rule for the session host's panes and the
 * Agents page probe: `<interpreter> /d /s /c "<line>"`, the arguments passed verbatim (/d skips
 * AutoRun; /s /c strip the outer quotes), as Node's own shell option does it. Nothing reads what
 * the launcher contains. `interpreter` is commandInterpreter's answer for the caller's own
 * environment. Throws a LauncherRefusal, before anything starts, for anything the shared static
 * rule refuses (launcherStaticRefusal: a refused character in the path or an argument, an ampersand
 * in the path, no drive or network share at its start, a line longer than LAUNCHER_LINE_LIMIT; the
 * same function the app's launch conversion calls), or when there is no command interpreter.
 */
export function launcherCommand(
  path: string,
  args: readonly string[],
  interpreter: string | null
): { file: string; args: string[] } {
  const refused = launcherStaticRefusal(path, args, true)
  if (refused) throw new LauncherRefusal(path, refused.reason)
  if (!interpreter) throw new LauncherRefusal(path, NO_INTERPRETER_REASON)
  return { file: interpreter, args: ['/d', '/s', '/c', `"${launcherLine(path, args)}"`] }
}
