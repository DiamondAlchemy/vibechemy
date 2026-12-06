import { pathKey } from '../sessionhost/pathKey'
import { hasWindowsRoot, windowsEnv } from '@shared/launch/windowsPath'
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/**
 * login/Finder-launched macOS apps inherit launchd's bare PATH (no homebrew),
 * which would break every bare `tmux`/`git` exec, every preset command, and the
 * env every pane inherits (spec section 2). Repair process.env.PATH once at
 * boot, before the tmux gate and before anything spawns.
 */
export const HOMEBREW_SENTINEL = '/opt/homebrew/bin'

/**
 * macOS/Linux fallback directories for the agent CLIs. Exported so the tests can assert the
 * exact resulting order. These are merged UNCONDITIONALLY (see repairPath) because an agent
 * installed AFTER the app booted must still be runnable — a PATH entry for a not-yet-existing
 * directory is harmless, and the lookup happens at exec time. Common installation directories:
 *   ~/.local/bin      claude, codex, cursor-agent, agy, grok (curl installers' common target)
 *   ~/.kimi-code/bin  kimi (code.kimi.com installer; it PATHs via ~/.zshrc, which the app never sources)
 *   ~/.grok/bin       grok (x.ai/cli installer's own target)
 *   ~/.bun/bin        anything installed with bun (an opencode install path)
 */
export const FALLBACK_DIRS = [
  HOMEBREW_SENTINEL,
  '/usr/local/bin',
  posix.join(homedir(), '.local', 'bin'),
  posix.join(homedir(), '.kimi-code', 'bin'),
  posix.join(homedir(), '.grok', 'bin'),
  posix.join(homedir(), '.bun', 'bin')
]

/** Current entries keep priority; captured + fallback dirs are appended, deduped. */
export function mergePath(
  current: string | undefined,
  captured: string | undefined,
  fallback: string[],
  platform = process.platform
): string {
  const windows = platform === 'win32'
  const delimiter = windows ? ';' : ':'
  const parts = new Map<string, string>()
  for (const p of [...(current ?? '').split(delimiter), ...(captured ?? '').split(delimiter), ...fallback]) {
    const key = windows ? p.toLowerCase() : p
    if (p && !parts.has(key)) parts.set(key, p)
  }
  return [...parts.values()].join(delimiter)
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Ask the user's login shell for its real PATH. Interactive+login (-il) so the
 * usual rc files run; the \x1f markers isolate the value from any rc-file noise.
 */
export function captureLoginShellPath(shell = process.env.SHELL || '/bin/zsh'): string | undefined {
  try {
    const r = spawnSync(shell, ['-ilc', 'printf "\\x1f%s\\x1f" "$PATH"'], {
      timeout: 3000,
      encoding: 'utf8',
      windowsHide: true
    })
    if (r.error) {
      console.warn('[pathRepair] login-shell PATH capture failed:', r.error.message)
      return undefined
    }
    // eslint-disable-next-line no-control-regex -- the \x1f markers are the point
    const m = /\x1f([^\x1f]*)\x1f/.exec(r.stdout ?? '')
    const path = m?.[1]?.trim()
    return path && path.includes('/') ? path : undefined
  } catch {
    return undefined
  }
}

/**
 * A terminal with Homebrew on PATH can skip the login-shell subprocess. Always merge the fallback
 * directories because Homebrew does not imply that agent directories are on PATH. tmux uses the
 * environment of the client creating the session, so each new pane inherits the app’s boot PATH
 * even if the server predates it.
 */
export function repairPath(
  env: Record<string, string | undefined> = process.env,
  capture: () => string | undefined = captureLoginShellPath,
  platform = process.platform,
  directory: (path: string) => boolean = isDirectory
): void {
  if (platform === 'win32') {
    repairWindowsPath(env, directory)
    return
  }
  const current = env.PATH ?? ''
  const captured = current.split(':').includes(HOMEBREW_SENTINEL) ? undefined : capture()
  env.PATH = mergePath(current, captured, FALLBACK_DIRS, platform)
}

/**
 * The Windows half of repairPath: append each known agent install folder that exists NOW, keeping
 * the original PATH spelling and order first. A folder is added only with a full root (a drive, or
 * a UNC server and share; never a relative, rootless, share-less or device path, which Windows
 * would resolve against whatever the current folder is or hand to the network) and only when it
 * holds no ';' (which would split into a second, relative entry). The profile variables are read
 * whatever their letter case and must themselves carry a full root. A PATH that was unset stays
 * unset when nothing is added: an empty PATH would make a launch search its own folder.
 *
 * Idempotent, so it is safe to run again: the Agents page runs it before every probe so an agent
 * installed after boot is found, and because chip launches forward the app's live PATH
 * (hostTmuxApi), the next chip sees the folder too. A folder that is removed later stays listed
 * (harmless). Only the boot run and the Agents probe call it; reading the registry PATH is not
 * done here.
 */
export function repairWindowsPath(
  env: Record<string, string | undefined>,
  directory: (path: string) => boolean = isDirectory
): void {
  const key = pathKey(Object.keys(env), 'win32') ?? 'PATH'
  const rooted = (name: string): string | undefined => {
    const value = windowsEnv(env, name)
    return value !== undefined && hasWindowsRoot(value) ? value : undefined
  }
  const [home, local, roaming] = [rooted('USERPROFILE'), rooted('LOCALAPPDATA'), rooted('APPDATA')]
  const candidates = [
    home && win32.join(home, '.local', 'bin'),
    local && win32.join(local, 'Programs', 'OpenAI', 'Codex', 'bin'),
    roaming && win32.join(roaming, 'npm'),
    home && win32.join(home, '.bun', 'bin'),
    home && win32.join(home, '.grok', 'bin'),
    home && win32.join(home, '.kimi-code', 'bin'),
    // Antigravity installs its Windows CLI under %LOCALAPPDATA%\agy\bin.
    local && win32.join(local, 'agy', 'bin'),
    // Cursor installs its command launchers here. A running app does not inherit later changes to
    // the registry’s user PATH.
    local && win32.join(local, 'cursor-agent')
  ]
  const installed = candidates.filter((p): p is string => !!p && !p.includes(';') && hasWindowsRoot(p) && directory(p))
  if (env[key] === undefined && installed.length === 0) return
  env[key] = mergePath(env[key], undefined, installed, 'win32')
}
