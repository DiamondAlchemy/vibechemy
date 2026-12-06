/**
 * Where a program is on Windows, by the session host's own rules.
 *
 * "Installed" must mean "a chip can start it", and a chip's program is found by
 * resolveExecutable in src/main/sessionhost/launch.ts: the effective PATH, folder by folder,
 * `.exe` then `.com`, and only when no native program of that name exists, `.cmd` then `.bat`.
 * This module asks exactly that function. A `.cmd` or `.bat` launcher it returns is installed when
 * the host would start it with clean arguments (launcherCommand accepts it with none); one the host
 * would refuse is the third state, found but not startable, with the host's own reason. A launch
 * whose own arguments hold a refused character is still refused at start: installed promises no
 * more than a clean start. There is no second PATH walk and no second launcher rule here.
 *
 * Windows only. macOS and Linux keep their login-shell probes (`zsh -lc command -v`).
 */
import {
  commandInterpreter,
  filesystem,
  hostWorkingDirectory,
  isLauncherScript,
  launcherCommand,
  LauncherRefusal,
  resolveExecutable,
  type Probes
} from '../sessionhost/launch'
import { hasWindowsRoot } from '@shared/launch/windowsPath'

export type ProgramLookup =
  /** A chip starts it: a native `.exe` or `.com`, or a `.cmd` or `.bat` launcher run through cmd.exe. */
  | { state: 'installed'; path: string }
  /** Only a `.cmd` or `.bat` launcher, which the session host refuses to start; `reason` says why. */
  | { state: 'launcher'; path: string; reason: string }
  | { state: 'missing' }

/** A bare program name: no folder, drive, stream or extension. */
const BARE_NAME = /^[A-Za-z0-9_-]+$/

/**
 * A copy of `env` for the search, without undefined values and with a PATH of rooted entries only.
 * The page asks "can a chip in ANY folder start it": an empty or relative entry resolves against
 * the launch folder, so it would answer for one folder and not another; such entries are dropped.
 * When no entry is left the PATH is removed, never left empty (an empty PATH searches the folder).
 * Every key that spells PATH in any letter case is treated so (a plain-object copy can hold two).
 */
function searchEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) if (value !== undefined) out[key] = value
  for (const key of Object.keys(out)) {
    if (key.toUpperCase() !== 'PATH') continue
    const rooted = out[key].split(';').filter(hasWindowsRoot)
    if (rooted.length > 0) out[key] = rooted.join(';')
    else delete out[key]
  }
  return out
}

/**
 * Never throws: any error from the file probes reads as `missing`, and is logged once with the
 * program name and the error's message. A program that is simply not there logs nothing.
 */
export function findWindowsProgram(
  bin: string,
  env: Record<string, string | undefined>,
  cwd?: string,
  probes: Probes = filesystem
): ProgramLookup {
  try {
    if (!BARE_NAME.test(bin)) return { state: 'missing' }
    const folder = cwd ?? hostWorkingDirectory()
    const clean = searchEnv(env)
    let path: string
    try {
      path = resolveExecutable(bin, folder, clean, 'win32', probes)
    } catch (error) {
      // Not being there is not an error (the folder exists: resolveExecutable checked it first);
      // anything else is a real error for the catch below.
      if (error instanceof Error && error.message === 'Program not found: ' + bin) return { state: 'missing' }
      throw error
    }
    if (!isLauncherScript(path)) return { state: 'installed', path }
    try {
      // The host's own check, as a chip with no arguments meets it, with the interpreter chosen
      // from the app's own environment (the host chooses from its own).
      launcherCommand(path, [], commandInterpreter(env, probes))
      return { state: 'installed', path }
    } catch (error) {
      if (!(error instanceof LauncherRefusal)) throw error
      return { state: 'launcher', path, reason: error.reason }
    }
  } catch (error) {
    console.warn(`[agents] finder: ${bin}: ${error instanceof Error ? error.message : String(error)}`)
    return { state: 'missing' }
  }
}

/**
 * For programs the app runs itself in the background (gh, cloudflared): the absolute path of a
 * native program, or null. A `.cmd` launcher counts as absent, even one a chip can start, because
 * execFile and spawn refuse to start one directly.
 */
export function findNativeProgram(
  bin: string,
  env: Record<string, string | undefined> = process.env,
  cwd?: string,
  probes?: Probes
): string | null {
  const found = findWindowsProgram(bin, env, cwd, probes)
  return found.state === 'installed' && !isLauncherScript(found.path) ? found.path : null
}
