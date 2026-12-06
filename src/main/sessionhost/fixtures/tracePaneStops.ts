// Opt-in observer for the real twenty-child test. Keep the stop and assertion
// deadlines intact. Write one report after the test and its normal teardown.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { spawn as spawnPty, type IPty } from 'node-pty'
import { onTestFinished, vi } from 'vitest'
import { SessionHost } from '../core'
import { spawnProgram } from '../terminal'

const realSpawnProgram = spawnProgram // before trackPanePids installs its test spy
type Event = { ms: number; event: string; value?: unknown }
interface Stop {
  tag: string
  pid?: number
  killMs?: number
  nativeExitMs?: number
  firstAbsentMs?: number
  hostProbes: number
  events: Event[]
}
// These are observation points in the pinned node-pty 1.2.0-beta.15 Windows implementation.
interface WindowsAgent {
  exitCode?: number
  kill(): void
  _getConsoleProcessList(): Promise<number[]>
  _$onProcessExit(code: number): void
}
function pidState(pid: number | undefined): string {
  if (!pid) return 'no-pid'
  try {
    process.kill(pid, 0)
    return 'present'
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? String(e)
  }
}
async function inspectWindows(pids: number[]): Promise<unknown> {
  // Look up only survivors, after the ordinary assertion. A tagged command line
  // distinguishes the original fixture from a new owner of the same PID.
  const filter = pids.map((pid) => 'ProcessId=' + pid).join(' OR ')
  const script = `
    $ErrorActionPreference = 'Stop'
    $rows = @(Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object {
      [pscustomobject]@{ pid = $_.ProcessId; image = $_.Name; createdUtc = $_.CreationDate.ToUniversalTime().ToString('o')
        tag = [regex]::Match([string]$_.CommandLine, 'mc-r44-[0-9a-f-]+-end').Value
        consoleListHelper = ([string]$_.CommandLine -match 'conpty_console_list_agent') }
    })
    ConvertTo-Json -Compress -InputObject $rows
  `
  try {
    const shell = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      timeout: 8000
    })
    return JSON.parse(stdout)
  } catch (e) {
    return { error: String(e) }
  }
}

export function tracePaneStops(file: string): {
  tag(index: number): string
  begin(pid: number | null): void
  reply(which: 'first' | 'repeat'): void
  pidPoll(present: number[]): void
  assertionFinished(): void
} {
  const run = randomUUID(),
    startedUtc = new Date().toISOString(),
    start = performance.now()
  const ms = (): number => Math.round((performance.now() - start) * 10) / 10
  const rows: Stop[] = []
  const pidPolls: { ms: number; present: number[] }[] = []
  const byPid = new Map<number, Stop>()
  const snapshots: { phase: string; requestedMs: number; completedMs?: number; identities?: unknown }[] = []
  const inspections: Promise<void>[] = []
  function event(row: Stop, name: string, value?: unknown): void {
    row.events.push({ ms: ms(), event: name, value })
  }
  function sample(row: Stop): string {
    const state = pidState(row.pid)
    if (state === 'ESRCH' && row.firstAbsentMs === undefined) {
      row.firstAbsentMs = ms()
      event(row, 'first-ESRCH')
    }
    return state
  }
  function checkpoint(phase: string): boolean {
    const present = new Set<number>()
    for (const row of rows) {
      const state = sample(row)
      event(row, phase, state)
      if (row.pid && state !== 'ESRCH') present.add(row.pid)
    }
    if (process.platform === 'win32' && present.size) {
      const snapshot: (typeof snapshots)[number] = { phase, requestedMs: ms() }
      snapshots.push(snapshot)
      inspections.push(
        inspectWindows([...present]).then((result) => {
          snapshot.completedMs = ms()
          snapshot.identities = result
        })
      )
    }
    return present.size > 0
  }

  // Host dispatch, including the second request which normally finds no session.
  const runCommand = SessionHost.prototype.run
  const dispatch = vi.spyOn(SessionHost.prototype, 'run').mockImplementation(function (
    this: SessionHost,
    command,
    viewer
  ) {
    if (command.op === 'kill') event(rows[rows.length - 1], 'host-received-kill')
    return runCommand.call(this, command, viewer)
  })
  const signal = process.kill.bind(process)
  const signals = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
    const row = sig === 0 ? undefined : byPid.get(pid)
    try {
      const result = signal(pid, sig)
      if (row) event(row, 'process.kill returned', sig ?? 'SIGTERM')
      return result
    } catch (e) {
      if (row) event(row, 'process.kill threw', String(e))
      throw e
    }
  })
  vi.mocked(spawnProgram).mockImplementation((launch, cols, lines) => {
    const row: Stop = { tag: launch.args.at(-1)!, hostProbes: 0, events: [] }
    rows.push(row)
    event(row, 'spawn')
    const program = realSpawnProgram(launch, cols, lines, process.platform, (...args) => {
      const child = spawnPty(...args) as IPty & { _isReady?: boolean; _agent?: WindowsAgent }
      const agent = child._agent
      if (process.platform === 'win32' && agent) {
        const nativeExit = agent._$onProcessExit.bind(agent)
        agent._$onProcessExit = (code) => {
          row.nativeExitMs = ms()
          event(row, 'native-process-exit', { code, pidState: sample(row) })
          nativeExit(code)
        }
        const list = agent._getConsoleProcessList.bind(agent)
        agent._getConsoleProcessList = () => {
          event(row, 'console-list-start')
          const pending = list()
          void pending.then(
            (pids) => event(row, 'console-list-result', { count: pids.length, includesPane: pids.includes(child.pid) }),
            (e) => event(row, 'console-list-error', String(e))
          )
          return pending
        }
        const killAgent = agent.kill.bind(agent)
        agent.kill = () => {
          event(row, 'conpty-kill-enter')
          killAgent()
          event(row, 'conpty-kill-return')
        }
      }
      const killPty = child.kill.bind(child)
      child.kill = (sig) => {
        event(row, 'pty-kill', { ready: child._isReady, signal: sig })
        killPty(sig)
      }
      child.onExit((exit) =>
        event(row, 'pty-exit', { ...exit, nativeCode: agent?.exitCode ?? null, pidState: sample(row) })
      )
      return child
    })
    const dispose = program.dispose.bind(program),
      hasExited = program.hasExited.bind(program)
    program.dispose = (exited) => {
      event(row, 'host-dispose', { exited })
      dispose(exited)
    }
    program.hasExited = () => {
      const gone = hasExited()
      if (gone) row.firstAbsentMs ??= ms()
      row.hostProbes++
      if (row.hostProbes === 1 || gone) event(row, 'host-hasExited', gone)
      return gone
    }
    return program
  })
  const timer = setInterval(() => {
    for (const row of rows) if (row.killMs !== undefined && row.firstAbsentMs === undefined) sample(row)
  }, 25)
  onTestFinished(async () => {
    try {
      // This hook runs after the original PID poll and afterEach. Keep the
      // original failure, but measure late deaths and identify remaining PIDs.
      if (checkpoint('after-teardown')) {
        const until = performance.now() + 10000
        while (performance.now() < until && rows.some((r) => r.pid && pidState(r.pid) !== 'ESRCH')) await delay(100)
        checkpoint('last-observation')
      }
      await Promise.all(inspections)
    } finally {
      clearInterval(timer)
      signals.mockRestore()
      dispatch.mockRestore()
      const reports = rows.map((row) => ({
        ...row,
        stopToNativeExitMs: elapsed(row.killMs, row.nativeExitMs),
        stopToFirstEsrchMs: elapsed(row.killMs, row.firstAbsentMs)
      }))
      appendFileSync(
        file,
        JSON.stringify({ run, startedUtc, platform: process.platform, rows: reports, pidPolls, snapshots }) + '\n'
      )
    }
  }, 25000)
  return {
    tag: (index: number) => `mc-r44-${run}-${index}-end`,
    begin(pid: number | null) {
      const row = rows[rows.length - 1]
      row.pid = pid ?? undefined
      if (pid) byPid.set(pid, row)
      row.killMs = ms()
      event(row, 'READY-seen-send-first-kill', pidState(row.pid))
    },
    reply(which: 'first' | 'repeat') {
      const row = rows[rows.length - 1]
      event(row, which + '-reply', sample(row))
    },
    pidPoll(present) {
      pidPolls.push({ ms: ms(), present })
    },
    assertionFinished: () => checkpoint('test-assertion')
  }
}
function elapsed(start: number | undefined, end: number | undefined): number | null {
  return start === undefined || end === undefined ? null : Math.round((end - start) * 10) / 10
}
