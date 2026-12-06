// Electron 39 / libuv 1.51 passes bInheritHandles=TRUE even for detached spawns.
// WMI starts this short-lived broker outside the app's process tree. Its only
// inherited handles can come from the provider. It opens the host's stderr itself.
import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { win32 } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { withReadBackoff } from './hostRecord'
import { windowsArguments } from './launch'
import type { LauncherChild } from './launcher'

const startBroker = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{
  ShowWindow = [uint16]0
  CreateFlags = [uint32](8 -bor 1024) # DETACHED_PROCESS and CREATE_UNICODE_ENVIRONMENT
  EnvironmentVariables = [string[]]$request.env
}
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = [string]$request.command
  CurrentDirectory = [string]$request.cwd
  ProcessStartupInformation = $startup
}
if ($result.ReturnValue -ne 0) { throw "WMI could not start the session host broker (code $($result.ReturnValue))" }
[Console]::Out.Write($result.ProcessId)
`

// The ticket authorizes starting one host. After spawn only the host owns its lifetime.
// A file that was just written can be held for a moment (antivirus): retry those codes twice.
const broker = `
const fs = require('node:fs')
const held = (op) => {
  for (let wait = 100; ; wait *= 2) {
    try { return op() } catch (err) {
      if (!['EBUSY', 'EPERM', 'EACCES'].includes(err.code) || wait > 200) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait)
    }
  }
}
const [ticket, stderr, ...args] = process.argv.slice(1)
if (!fs.existsSync(ticket)) process.exit(1)
const fd = held(() => fs.openSync(stderr, 'r+'))
const child = require('node:child_process').spawn(process.execPath, args, {
  detached: true, windowsHide: true, stdio: ['ignore', 'ignore', fd]
})
child.once('error', err => { fs.writeSync(fd, err.message); process.exitCode = 1 })
child.once('spawn', () => {
  child.unref()
  try {
    held(() => fs.writeFileSync(ticket, String(child.pid), {flag:'r+'}))
    held(() => fs.renameSync(ticket, ticket + '.pid'))
  } catch (err) {
    fs.writeSync(fd, err.message)
    process.exitCode = 1
  }
})
`

const HELD = new Set(['EBUSY', 'EPERM', 'EACCES'])

/** A reply held by another process (antivirus scanning a new file) is not yet readable, like a missing one. */
function publishedPid(path: string): number | 'absent' | 'held' {
  let text: string
  try {
    text = readFileSync(path, 'ascii')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return 'absent'
    if (code !== undefined && HELD.has(code)) return 'held'
    throw error
  }
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid session host broker reply')
  return value
}

async function spawnBroker(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number
): Promise<number> {
  const shell = win32.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const command = windowsArguments([executable, ...args])
  const environment = Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [key + '=' + value]))
  return new Promise<number>((resolve, reject) => {
    const helper = execFile(
      shell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', startBroker],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 4096, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return reject(error)
        const pid = Number(stdout.trim())
        if (!Number.isSafeInteger(pid) || pid < 1) return reject(new Error('WMI returned no session host broker PID'))
        resolve(pid)
      }
    )
    helper.stdin!.on('error', reject)
    helper.stdin!.end(JSON.stringify({ cwd, command, env: environment }))
  })
}

export async function startWindowsHost(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  stderr: string,
  brokerTimeoutMs: number,
  isAlive: (pid: number) => boolean,
  launchBroker = spawnBroker
): Promise<LauncherChild> {
  const ticket = stderr + '.ticket'
  const reply = ticket + '.pid'
  const until = performance.now() + brokerTimeoutMs
  writeFileSync(ticket, '', { flag: 'wx', mode: 0o600 })
  try {
    // Send the environment on stdin. It can contain credentials and exceed the command-line limit.
    const brokerPid = await launchBroker(
      executable,
      ['-e', broker, '--', ticket, stderr, ...args],
      cwd,
      env,
      brokerTimeoutMs
    )
    for (;;) {
      const pid = publishedPid(reply)
      if (typeof pid === 'number') return { pid, isExited: () => !isAlive(pid) }
      if (pid === 'absent' && !isAlive(brokerPid)) {
        // Publication immediately precedes exit. Recheck after observing the exit.
        if (publishedPid(reply) !== 'absent') continue
        throw new Error('Session host broker exited before starting the host')
      }
      if (performance.now() >= until) throw new Error('Timed out starting session host broker')
      await delay(20)
    }
  } finally {
    await removeStartFiles([ticket, reply])
  }
}

/** Never replaces the outcome, a started host or the broker's own error. The names are unique to each start. */
async function removeStartFiles(files: string[]): Promise<void> {
  for (const file of files) {
    try {
      await withReadBackoff(() => rmSync(file, { force: true }), delay)
    } catch (error) {
      console.warn(`Session host start: could not remove ${file}: ${String(error)}`)
    }
  }
}
