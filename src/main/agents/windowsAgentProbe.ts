/**
 * The Agents page probe on Windows. Windows has no /bin/zsh, so the login-shell
 * probes in AgentSetupService failed there and every family read "not installed". Here each
 * family's program is found by the session host's own rules (programFinder.ts) and run directly,
 * with no shell, under the same time limits. Loaded only on win32.
 *
 * Read-only like the Mac probe: it runs `--version` and the catalog's status command, checks that
 * a sign-in file exists, and never reads credential contents or runs an installer.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { installLineFor, noteFor, type AgentFamily, type AgentStatus } from '../../shared/agents/catalog'
import { isPlainWord, powershellCallLine, programArgs } from '../../shared/agents/windowsCommand'
import { repairWindowsPath } from '../boot/pathRepair'
import { commandInterpreter, filesystem, isLauncherScript, launcherCommand, type Probes } from '../sessionhost/launch'
import { findWindowsProgram, type ProgramLookup } from './programFinder'

/** One finished run: its standard output and whether it exited 0. Null = it never started, or was stopped. */
export type ProgramRun = { ok: boolean; stdout: string } | null
export type RunProgram = (
  file: string,
  args: string[],
  options: { timeout: number; verbatim: boolean }
) => Promise<ProgramRun>

/** Runs a program with no shell and no console window; never throws. */
export const runProgram: RunProgram = (file, args, { timeout, verbatim }) =>
  new Promise((resolve) => {
    try {
      execFile(file, args, { timeout, windowsHide: true, windowsVerbatimArguments: verbatim }, (err, stdout) => {
        if (!err) return resolve({ ok: true, stdout: String(stdout) })
        // A numeric code means it ran and exited non-zero; otherwise it never started or hit the limit.
        resolve(typeof err.code === 'number' && !err.killed ? { ok: false, stdout: String(stdout) } : null)
      })
    } catch {
      resolve(null) // spawn errors such as EINVAL are thrown synchronously
    }
  })

/** Resolve with null once `ms` passes, whatever `work` does: a hung program never wedges the card. */
function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms)
    timer.unref?.()
    work.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(null)
      }
    )
  })
}

/**
 * Claude account profiles on Windows: each account has its own config folder (junctions to the
 * shared folders) and its own sign-in file. A running pane cannot switch account there yet, and
 * the plan and usage per account need the token's value, so the account editor says so in place
 * of the per-pane switch line.
 */
export const CLAUDE_PROFILES_WINDOWS_NOTE =
  "On Windows a pane keeps the account it started with: to use another account, start a new pane from that account's chip. " +
  'Each account has its own settings.json (your theme and bypass-mode choice are copied once, when you have set ' +
  'them), and the plan and usage per account are not shown here. Panes started from this chip share one saved ' +
  'login; signing in again replaces it.'

/** The Mac probes' time limits (version 8 s, status 10 s); `grace` is the backstop past a run's own limit. */
export const WINDOWS_PROBE_LIMITS = { version: 8_000, auth: 10_000, grace: 1_000 }

export interface Route {
  file: string
  args: string[]
  verbatim: boolean
}

/**
 * How to run a found program with fixed argument words. A native program runs directly. Node
 * refuses to start a `.cmd` or `.bat` itself, so a launcher runs exactly as the session host starts
 * it in a pane (launcherCommand: `<interpreter> /d /s /c "<line>"`, verbatim). A launcher the host
 * refuses is not run at all, and every argument must be a plain word or `--version`, checked here
 * for any caller.
 */
export function windowsRoute(
  found: ProgramLookup,
  args: readonly string[],
  env: Record<string, string | undefined>,
  probes: Probes = filesystem
): Route | null {
  if (!args.every((arg) => arg === '--version' || isPlainWord(arg))) return null
  if (found.state !== 'installed') return null
  if (!isLauncherScript(found.path)) return { file: found.path, args: [...args], verbatim: false }
  try {
    const command = launcherCommand(found.path, args, commandInterpreter(env, probes))
    return { file: command.file, args: command.args, verbatim: true }
  } catch {
    return null // a LauncherRefusal: the host would not start it either
  }
}

export interface WindowsProbeOptions {
  /**
   * The environment searched and repaired. Default process.env, so a known install folder that
   * appeared after boot also reaches the next chip launch (hostTmuxApi forwards this PATH).
   */
  env?: Record<string, string | undefined>
  /** Re-check the known install folders before each probe (default repairWindowsPath). */
  refreshPath?: (env: Record<string, string | undefined>) => void
  /** The folder the finder checks exists before searching (default: the host's home folder). */
  cwd?: string
  /** File probes for the finder (default: the real filesystem). */
  probes?: Probes
  run?: RunProgram
  exists?: (path: string) => boolean
  home?: string
  limits?: typeof WINDOWS_PROBE_LIMITS
}

/** The message of a caught error, for one log line (never an environment value). */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function probeWindowsFamilies(
  families: readonly AgentFamily[],
  options: WindowsProbeOptions = {}
): Promise<AgentStatus[]> {
  const env = options.env ?? process.env
  try {
    ;(options.refreshPath ?? repairWindowsPath)(env)
  } catch (error) {
    // A failed re-check leaves the PATH as it was; the probe still runs.
    console.warn(`[agents] PATH re-check: ${messageOf(error)}`)
  }
  // One family's failure never empties the page: that family reads not installed.
  return Promise.all(
    families.map((f) =>
      probeWindowsFamily(f, env, options).catch((error: unknown) => {
        console.warn(`[agents] probe of ${f.id}: ${messageOf(error)}`)
        return windowsRow(f, { state: 'missing' })
      })
    )
  )
}

/** The row for one family; every field the Windows card reads is set here, and only here. */
function windowsRow(
  f: AgentFamily,
  found: ProgramLookup,
  probed: { version: string | null; authed: boolean | null; login: string | null } = {
    version: null,
    authed: null,
    login: null
  }
): AgentStatus {
  return {
    id: f.id,
    title: f.title,
    bin: f.bin,
    presets: f.presets,
    installed: found.state === 'installed',
    ...(found.state === 'launcher' ? { launcher: found.path, launcherRefusal: found.reason } : {}),
    ...(f.id === 'claude' ? { accountProfilesNote: CLAUDE_PROFILES_WINDOWS_NOTE } : {}),
    version: probed.version,
    authed: probed.authed,
    install: found.state === 'launcher' ? undefined : installLineFor(f, 'win32'),
    login: probed.login ?? undefined,
    note: noteFor(f, 'win32')
  }
}

async function probeWindowsFamily(
  f: AgentFamily,
  env: Record<string, string | undefined>,
  options: WindowsProbeOptions
): Promise<AgentStatus> {
  const { run = runProgram, exists = existsSync, limits = WINDOWS_PROBE_LIMITS } = options
  const found = findWindowsProgram(f.bin, env, options.cwd, options.probes)
  const runWith = (args: string[], timeout: number): Promise<ProgramRun> => {
    const route = windowsRoute(found, args, env, options.probes)
    if (!route) return Promise.resolve(null)
    let work: Promise<ProgramRun>
    try {
      work = run(route.file, route.args, { timeout, verbatim: route.verbatim })
    } catch {
      return Promise.resolve(null) // a run that throws synchronously is a null result, like one that fails
    }
    return withDeadline(work, timeout + limits.grace)
  }
  // Version is decoration: its first line, whatever the exit code (as `| head -1` gives on the Mac).
  const versionRun = found.state === 'missing' ? null : await runWith(['--version'], limits.version)
  const version = versionRun?.stdout.split(/\r?\n/)[0].trim() || null
  let authed: boolean | null = null
  if (f.authFile) {
    // The home folder is asked for only here, for a family with a ~/ sign-in file. A failure leaves
    // this family's sign-in unknown and changes nothing else.
    try {
      const file = f.authFile.startsWith('~/') ? win32.join(options.home ?? homedir(), f.authFile.slice(2)) : f.authFile
      authed = exists(file)
    } catch (error) {
      console.warn(`[agents] sign-in file of ${f.id}: ${messageOf(error)}`)
      authed = null
    }
  } else if (f.authCmd && found.state !== 'missing') {
    const args = programArgs(f.authCmd.cmd, f.bin)
    const out = args ? await runWith(args, limits.auth) : null
    authed = out?.ok ? new RegExp(f.authCmd.ok, 'i').test(out.stdout.trim()) : null
  }
  // Sign-in is typed as the found program's full path, so it never depends on a blocked .ps1.
  const loginArgs = f.login ? programArgs(f.login, f.bin) : null
  const login = found.state !== 'missing' && loginArgs ? powershellCallLine(found.path, loginArgs) : null
  return windowsRow(f, found, { version, authed, login })
}
