import { execFile } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** The one bounded Windows process query: Windows PowerShell by full path, UTF-8 output, stop on error. */
export async function windowsPowerShell(command: string, timeout: number, run: typeof exec = exec): Promise<string> {
  const root = process.env.SystemRoot
  if (!root) throw new Error('SystemRoot is not set: cannot locate Windows PowerShell')
  const shell = win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ${command}`
  const options = { timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }
  return (await run(shell, ['-NoProfile', '-NonInteractive', '-Command', script], options)).stdout
}
