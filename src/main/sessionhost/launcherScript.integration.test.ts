/**
 * Windows only: a `.cmd` launcher started by the session host under a real ConPTY.
 * Skipped on macOS and Linux. Run from the repository root in PowerShell with a scratch folder:
 *
 *   $env:TEMP = $env:TMP = 'C:\work\vibechemy-tests\tmp-launchers'; mkdir $env:TEMP -Force | Out-Null
 *   node node_modules\vitest\vitest.mjs run src/main/sessionhost/launcherScript.integration.test.ts
 *
 * Each test writes two launchers into its temp folder, `launch.cmd` and `launch-delayed.cmd` (the
 * same with `setlocal enabledelayedexpansion`, as Cursor's launcher has), both forwarding `%*` to a
 * small Node program. Every process a test starts carries a fresh marker in its command line; the
 * test looks for it with Get-CimInstance, names any survivor in its failure, and then stops exactly
 * those processes by pid. Cleanup attempts every step even if the test or an earlier step fails.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startServer } from './server'
import { SessionClient } from './client'
import { removeHostTestDirectory, trackPanePids } from './fixtures/teardown'
import type { Launch } from '../../shared/sessionhost/protocol'

const PROGRAM = `import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const [mode, marker, ...rest] = process.argv.slice(2)
const grandchild = () =>
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', marker], { stdio: 'ignore' }).unref()
if (mode === 'file-env') {
  writeFileSync(process.env.MC_ARGV_FILE, JSON.stringify([process.env.MC_FAKE_BEARER, rest]))
  process.stdout.write('FILE ENV READY ' + marker + '\\r\\n')
} else if (mode === 'argv') {
  writeFileSync(process.env.MC_ARGV_FILE, JSON.stringify(rest))
  process.stdout.write('LAUNCHER OUTPUT ' + marker + '\\r\\n')
  setTimeout(() => process.exit(7), 300)
} else if (mode === 'hold') {
  grandchild()
  process.stdout.write('HOLDING ' + marker + '\\r\\n')
  setInterval(() => {}, 1000)
} else if (mode === 'leave') {
  grandchild()
  process.stdout.write('LEAVING ' + marker + '\\r\\n')
  setTimeout(() => process.exit(0), 500)
} else if (mode === 'cooked') {
  process.stdout.write('COOKED ' + marker + '\\r\\n')
  setInterval(() => {}, 1000)
}
`
const MODES = [
  { label: 'plain', file: 'launch.cmd', head: '@echo off' },
  { label: 'delayed expansion', file: 'launch-delayed.cmd', head: '@echo off\r\nsetlocal enabledelayedexpansion' }
] as const

// Cleared at the start of every beforeEach, so a failure there never leaves afterEach acting on
// the previous test's folder, server or client.
let dir: string | undefined
let server: Awaited<ReturnType<typeof startServer>> | undefined
let client: SessionClient | undefined
let panePids: (() => number[]) | undefined
let stopped: number[] = []
/**
 * Every process a test starts carries this in its command line. It is never empty: an empty marker
 * would match every command line on the machine, and the cleanup stops what matches.
 */
const newMarker = (): string => 'mclaunch' + randomUUID().replace(/-/g, '')
const MARKER = /^mclaunch[0-9a-f]{32}$/
let marker = newMarker()
const token = 'launcher-script-test'
const name = 'pane'

const run = promisify(execFile)
const live = (): SessionClient => {
  if (!client) throw new Error('No client: beforeEach did not finish')
  return client
}
const folder = (): string => {
  if (!dir) throw new Error('No temp folder: beforeEach did not finish')
  return dir
}

/**
 * "pid name" of every process whose command line holds the marker (this query excluded). Nothing at
 * all unless the marker has its full expected form, checked here and again by the PowerShell side.
 */
async function markerProcesses(): Promise<string[]> {
  if (!MARKER.test(marker)) return []
  const script =
    'if ($env:MC_LAUNCHER_MARKER.Length -ne 40) { exit 3 }; ' + // 'mclaunch' and 32 hex digits
    'Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine' +
    ' -and $_.CommandLine.Contains($env:MC_LAUNCHER_MARKER) } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }'
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    timeout: 20_000,
    env: { ...process.env, MC_LAUNCHER_MARKER: marker }
  })
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Waits until nothing carries the marker; the failure names what is left. With `since` (the moment
 * an operation returned) it prints how long after it a marked process was last seen and when none
 * was left: a measurement, not an assertion.
 */
async function expectNothingLeft(what: string, since?: number): Promise<void> {
  let left: string[] = []
  let lastSeen: number | null = null
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    left = await markerProcesses()
    if (left.length === 0) {
      if (since !== undefined)
        console.log(
          `TIMING ${what}: a marked process was last seen ${lastSeen === null ? 'never (none at the first look)' : `${lastSeen} ms`}` +
            ` after it returned; none was left at ${Date.now() - since} ms`
        )
      return
    }
    if (since !== undefined) lastSeen = Date.now() - since
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  expect(left, `${what}: these processes started under the launcher are still running`).toEqual([])
}

/** Runs every cleanup step, each even when an earlier one threw, then throws the first error. */
async function everyStep(...steps: Array<() => unknown>): Promise<void> {
  const errors: unknown[] = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw errors[0]
}

function launcher(mode: (typeof MODES)[number], args: string[], env: Record<string, string> = {}): Launch {
  return { file: join(folder(), mode.file), args, cwd: folder(), env, unsetEnv: [] }
}
const capture = (): Promise<string> => live().request({ op: 'capture', name, history: 50 })

async function create(launch: Launch, ready: string): Promise<void> {
  await live().request({ op: 'create', name, cols: 100, rows: 10, launch })
  await expect.poll(capture, { timeout: 10_000, message: `waiting for ${ready} on the pane` }).toContain(ready)
}

/** The pane must end by itself; if it does not, the failure shows its last screen. */
async function expectPaneEnded(exitCode?: number): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    const [info] = await live().request({ op: 'census' })
    if (info?.dead) {
      if (exitCode !== undefined) expect(info.exitCode, 'the pane exit code').toBe(exitCode)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error('The pane did not end within 10 s. Its last screen:\n' + (await capture()).trimEnd())
}

describe.runIf(process.platform === 'win32')('a .cmd launcher in a real Windows pane', () => {
  beforeEach(async () => {
    marker = newMarker() // first, before anything that can throw; never reset to an empty string
    dir = undefined
    server = undefined
    client = undefined
    panePids = undefined
    stopped = []
    panePids = trackPanePids()
    dir = mkdtempSync(join(tmpdir(), 'sh-cmd-'))
    if (/["%!^&]/.test(dir + process.execPath))
      throw new Error('This test needs a temp folder and node path without " % ! ^ &')
    writeFileSync(join(dir, 'program.mjs'), PROGRAM)
    for (const mode of MODES)
      writeFileSync(join(dir, mode.file), `${mode.head}\r\n"${process.execPath}" "${join(dir, 'program.mjs')}" %*\r\n`)
    const socket = '\\\\.\\pipe\\sh-cmd-' + randomUUID()
    server = await startServer({ socket, token })
    client = await SessionClient.connect(socket, token)
  }, 60_000)

  afterEach(async () => {
    let pids: number[] = []
    await everyStep(
      () => client?.close(),
      () => server?.close(),
      // Stop exactly what this test started (its marker), and wait for those pids too.
      async () => {
        for (const line of await markerProcesses().catch(() => [])) {
          const pid = Number(line.split(' ')[0])
          try {
            process.kill(pid)
            stopped.push(pid)
          } catch {
            // already gone
          }
        }
      },
      () => {
        pids = panePids?.() ?? [] // also restores the spawnProgram spy
      },
      () => (dir ? removeHostTestDirectory(dir, [...pids, ...stopped]) : undefined)
    )
  }, 60_000) // the close alone can take 5 s, so Vitest's 10 s hook default could cut the cleanup off

  it.runIf(process.platform === 'win32')(
    'passes the file value through cmd.exe to the child environment',
    async () => {
      const file = join(folder(), 'bearer-file')
      const result = join(folder(), 'result.json')
      const fake = 'obvious-fake-%value%!'
      writeFileSync(file, fake)
      const spec = {
        ...launcher(MODES[1], ['file-env', marker, 'two words'], { MC_ARGV_FILE: result }),
        envFromFile: { MC_FAKE_BEARER: file }
      }
      await create(spec, 'FILE ENV READY')
      expect(JSON.parse(readFileSync(result, 'utf8'))).toEqual([fake, ['two words']])
      expect(await live().request({ op: 'describe', name })).toMatchObject({ launch: spec })
      expect(JSON.stringify(spec)).not.toContain(fake)
      expect(readFileSync(spec.file, 'utf8')).not.toContain(fake)
      expect(await capture()).not.toContain(fake)
      await expectPaneEnded(0)
    },
    60_000
  )

  for (const mode of MODES) {
    it(`${mode.label}: starts, gets its arguments intact, shows its output and passes its exit code`, async () => {
      const argvFile = join(folder(), 'argv.json')
      const args = ['two words', 'paren(s)', 'trailing\\', '', '-m', 'zai-coding-plan/glm-5.3']
      await create(launcher(mode, ['argv', marker, ...args], { MC_ARGV_FILE: argvFile }), 'LAUNCHER OUTPUT')
      await expect.poll(() => existsSync(argvFile), { timeout: 5_000 }).toBe(true)
      expect(JSON.parse(readFileSync(argvFile, 'utf8'))).toEqual(args)
      await expectPaneEnded(7)
      await live().request({ op: 'release', name })
      await expectNothingLeft('after the program exited and the pane was released')
    }, 60_000)

    it(`${mode.label}: closing the pane while a grandchild runs leaves nothing behind`, async () => {
      await create(launcher(mode, ['hold', marker]), 'HOLDING')
      // cmd.exe, the program and its grandchild all carry the marker before the close.
      await expect.poll(async () => (await markerProcesses()).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
      await live().request({ op: 'kill', name })
      const returned = Date.now() // kill returns when cmd.exe, the pane's own process, is gone
      expect(await live().request({ op: 'census' })).toEqual([])
      await expectNothingLeft(`${mode.label}, after the pane was closed (kill)`, returned)
    }, 60_000)
  }

  it('Quit and Close All Panes (host shutdown) leaves nothing behind', async () => {
    await create(launcher(MODES[1], ['hold', marker]), 'HOLDING')
    await expect.poll(async () => (await markerProcesses()).length, { timeout: 10_000 }).toBeGreaterThanOrEqual(3)
    await live().request({ op: 'shutdown' })
    await server?.closed
    await expectNothingLeft('after the host shut down (shutdown)', Date.now())
  }, 60_000)

  // A program that leaves a background child and exits by itself, through a launcher and, as the
  // control, started directly: if only the control passes, the leak is the launcher's.
  for (const direct of [false, true]) {
    it(`${direct ? 'control, node started directly' : 'launcher'}: a program that exits by itself leaves nothing behind`, async () => {
      const launch: Launch = direct
        ? {
            file: process.execPath,
            args: [join(folder(), 'program.mjs'), 'leave', marker],
            cwd: folder(),
            env: {},
            unsetEnv: []
          }
        : launcher(MODES[0], ['leave', marker])
      await create(launch, 'LEAVING')
      await expectPaneEnded(0)
      await live().request({ op: 'release', name })
      expect(await live().request({ op: 'census' })).toEqual([])
      await expectNothingLeft('after the program exited by itself and the pane was released')
    }, 60_000)
  }

  // With a launcher in cooked input mode, Ctrl+C reaches both the child and cmd.exe. After the
  // child exits, cmd.exe can wait for batch-job confirmation. This case matches the English Windows
  // prompt and answers it. Closing the pane also ends the session.
  for (const answer of ['y', 'close'] as const) {
    it(`launcher: Ctrl+C in a cooked-mode program leaves cmd.exe's question; ${answer === 'y' ? 'answering y' : 'closing the pane'} leaves nothing`, async () => {
      await create(launcher(MODES[0], ['cooked', marker]), 'COOKED')
      await live().input(name, '\x03')
      await expect
        .poll(capture, { timeout: 10_000, message: "waiting for cmd.exe's question" })
        .toMatch(/Terminate batch job \(Y\/N\)\?/)
      if (answer === 'y') {
        await live().input(name, 'y\r')
        await expectPaneEnded()
        await live().request({ op: 'release', name })
      } else {
        await live().request({ op: 'kill', name })
      }
      expect(await live().request({ op: 'census' })).toEqual([])
      await expectNothingLeft(`after Ctrl+C and ${answer === 'y' ? 'the answer y' : 'closing the pane'}`)
    }, 60_000)
  }

  it('control, node started directly: Ctrl+C ends the pane with no prompt left', async () => {
    const launch: Launch = {
      file: process.execPath,
      args: [join(folder(), 'program.mjs'), 'cooked', marker],
      cwd: folder(),
      env: {},
      unsetEnv: []
    }
    await create(launch, 'COOKED')
    await live().input(name, '\x03')
    await expectPaneEnded()
    await live().request({ op: 'release', name })
    await expectNothingLeft('after Ctrl+C')
  }, 60_000)
})
