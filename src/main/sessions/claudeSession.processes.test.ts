import { afterEach, expect, it, vi } from 'vitest'
import { readProcessIdentities } from './claudeSession'

const PS = ['    1     0 Sat Nov 28 09:00:01 2026', '  100     1 Sat Nov 28 11:54:53 2026', 'garbage line', ''].join(
  '\n'
)

afterEach(() => vi.unstubAllEnvs())

function windowsRun(stdout: string): ReturnType<typeof vi.fn> {
  vi.stubEnv('SystemRoot', 'C:\\Windows')
  return vi.fn(async () => ({ stdout, stderr: '' }))
}

it('reads the Windows process table with one CIM query through the launcher runner', async () => {
  // The Windows fixture puts claude.exe directly beneath the session host. Its registry start time
  // is 260 ms later than the process creation time.
  const run = windowsRun('29068 30192 2026-11-28T17:54:49.7822100Z\r\n19136 29068 2026-11-28T17:54:53.4532640Z\r\n\r\n')
  const processes = await readProcessIdentities('win32', run as never)
  expect(run).toHaveBeenCalledOnce()
  const [shell, args, options] = run.mock.calls[0] as unknown as [string, string[], object]
  expect(shell).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command'])
  expect(args[3]).toContain('Get-CimInstance Win32_Process')
  expect(args[3]).not.toMatch(/CommandLine|-Filter/)
  expect(options).toEqual({ timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
  expect(processes).toEqual([
    { pid: 29068, ppid: 30192, startedAt: Date.parse('2026-11-28T17:54:49.782Z') },
    { pid: 19136, ppid: 29068, startedAt: 1795888493453 }
  ])
  expect(processes[1].startedAt).toBeLessThanOrEqual(1795888493713)
})

it('keeps the query safe for a process without a creation time and for any user culture', async () => {
  const run = windowsRun('')
  await readProcessIdentities('win32', run as never)
  const script = (run.mock.calls[0] as unknown as [string, string[]])[1][3]
  // Under Stop, one process with no CreationDate would fail the whole
  // query; the filter skips it. PowerShell cannot run here, so pin the guard in the script itself.
  expect(script).toContain('Where-Object CreationDate |')
  expect(script).toContain("ToString('o', [Globalization.CultureInfo]::InvariantCulture)")
})

it('stops on the first PowerShell error and writes UTF-8, so a failure is never read as an empty table', async () => {
  const run = windowsRun('')
  await readProcessIdentities('win32', run as never)
  const script = (run.mock.calls[0] as unknown as [string, string[]])[1][3]
  expect(script).toMatch(
    /^\$ErrorActionPreference = 'Stop'; \[Console\]::OutputEncoding = \[Text\.UTF8Encoding\]::new\(\$false\); Get-CimInstance /
  )
})

it.each([
  ['a bare number', '19136 29068 0'],
  ['a date without a time', '19136 29068 2026-11-28'],
  ['a local offset', '19136 29068 2026-11-28T17:54:53.4532640+01:00'],
  ['no UTC marker', '19136 29068 2026-11-28T17:54:53.4532640'],
  ['an extra field', '19136 29068 2026-11-28T17:54:53Z extra']
])('drops a Windows line whose time is not ISO UTC: %s', async (_name, line) => {
  const run = windowsRun(`${line}\r\n29068 30192 2026-11-28T17:54:49Z\r\n`)
  expect(await readProcessIdentities('win32', run as never)).toEqual([
    { pid: 29068, ppid: 30192, startedAt: Date.parse('2026-11-28T17:54:49Z') }
  ])
})

it('fails with a typed error, not a TypeError, when SystemRoot is not set', async () => {
  vi.stubEnv('SystemRoot', undefined)
  const run = vi.fn()
  const failure = await readProcessIdentities('win32', run as never).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).not.toBeInstanceOf(TypeError)
  expect((failure as Error).message).toMatch(/SystemRoot/)
  expect(run).not.toHaveBeenCalled()
})

it.each(['darwin', 'linux'] as const)('reads the %s process table with one ps call, as before', async (platform) => {
  const run = vi.fn(async () => ({ stdout: PS, stderr: '' }))
  const processes = await readProcessIdentities(platform, run as never)
  expect(run).toHaveBeenCalledExactlyOnceWith('ps', ['-axo', 'pid=,ppid=,lstart='], {
    timeout: 3000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }
  })
  expect(processes).toEqual([
    { pid: 1, ppid: 0, startedAt: Date.parse('Sat Nov 28 09:00:01 2026') },
    { pid: 100, ppid: 1, startedAt: Date.parse('Sat Nov 28 11:54:53 2026') }
  ])
})
