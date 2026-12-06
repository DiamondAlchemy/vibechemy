import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { windowsPowerShell } from '../sessions/windowsPowerShell'

const exec = promisify(execFile)
export type ProcessIdentity = 'ours' | 'not-ours' | 'unknown'

async function readCommandLine(pid: number, platform: NodeJS.Platform, timeout: number): Promise<string> {
  if (platform === 'win32')
    return windowsPowerShell(`(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`, timeout)
  return (await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], { timeout, windowsHide: true })).stdout
}

export function hostGenerationId(socket: string): string | undefined {
  const match = /(?:^|[/\\])(?:vc-host-([0-9a-f]{12})|([0-9a-f]{12})\.s)$/i.exec(socket)
  return match ? (match[1] ?? match[2]).toLowerCase() : undefined
}

// The allocated endpoint embeds this generation's random 6-byte id on both platforms.
// Missing or unreadable evidence cannot establish that a different process owns the PID.
export async function inspectRecordedHost(
  pid: number,
  socket: string,
  platform = process.platform,
  read = readCommandLine
): Promise<ProcessIdentity> {
  const id = hostGenerationId(socket)
  if (!id) return 'unknown'
  const windows = platform === 'win32'
  for (let attempt = 0; attempt < (windows ? 2 : 1); attempt++) {
    try {
      const line = (await read(pid, platform, windows ? 15000 : 2500)).trim()
      // ps may print only a parenthesized/bracketed process name when argv is unavailable.
      if (line && !/^(?:\([^\n]*\)|\[[^\n]*\])$/.test(line))
        return line.toLowerCase().includes(id) ? 'ours' : 'not-ours'
    } catch {
      // A cold CIM provider can exceed a first budget. Retry once using a fresh process.
    }
  }
  return 'unknown'
}
