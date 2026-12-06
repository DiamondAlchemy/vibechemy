import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

const exec = promisify(execFile)

async function binaryExists(name: string): Promise<boolean> {
  try {
    await exec('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', '_', name], { cwd: homedir(), timeout: 5000 })
    return true
  } catch {
    return false
  }
}

interface ClipboardOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  exists?: (name: string) => Promise<boolean>
}

async function chooseClipboard({
  platform = process.platform,
  env = process.env,
  exists = binaryExists
}: ClipboardOptions): Promise<string | null> {
  if (platform === 'darwin') return 'pbcopy'
  if (platform === 'win32') return null
  // Probe only tools that can reach this display. Redirect resident clipboard owners' output
  // so the copy-pipe job can finish while they continue serving the selection.
  if (env.WAYLAND_DISPLAY && (await exists('wl-copy'))) return 'wl-copy >/dev/null 2>&1'
  if (env.DISPLAY) {
    if (await exists('xclip')) return 'xclip -selection clipboard -i >/dev/null 2>&1'
    if (await exists('xsel')) return 'xsel --clipboard --input >/dev/null 2>&1'
  }
  return null
}

let cached: Promise<string | null> | undefined

/** Concurrent spawns share a probe. Cache a found tool and retry a miss on the next server configuration.
 * A display change requires restarting the tmux server because it keeps its own display environment. */
export async function resolveClipboardCommand(options?: ClipboardOptions): Promise<string | null> {
  if (options) return chooseClipboard(options)
  const probe = (cached ??= chooseClipboard({}))
  const command = await probe
  if (command === null && cached === probe) cached = undefined
  return command
}

export function resetClipboardCommand(): void {
  cached = undefined
}
