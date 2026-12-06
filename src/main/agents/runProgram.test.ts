import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProgram } from './windowsAgentProbe'

// The real execFile wrapper behind the Windows probe, run with this Node binary so it works on
// every platform. No shell, no console window.
const node = process.execPath
const opts = { timeout: 5_000, verbatim: false }
const scratch = mkdtempSync(join(tmpdir(), 'mc-runprogram-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('runProgram', () => {
  it('returns the output of a program that exits 0', async () => {
    expect(await runProgram(node, ['-e', "process.stdout.write('tool 1.2.3\\nmore\\n')"], opts)).toEqual({
      ok: true,
      stdout: 'tool 1.2.3\nmore\n'
    })
  })

  it('returns the output with ok false for a program that exits 1', async () => {
    // exitCode, not exit(): the process ends only after its output is flushed.
    expect(await runProgram(node, ['-e', "process.stdout.write('v2'); process.exitCode = 1"], opts)).toEqual({
      ok: false,
      stdout: 'v2'
    })
  })

  it('returns null at the time limit for a program that never exits, and the child is gone', async () => {
    const pidFile = join(scratch, 'hang.pid')
    const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`
    // A limit with room for a cold Node start on a loaded machine; the test waits for the child to
    // write its pid instead of assuming it already has.
    const limit = 6_000
    const started = Date.now()
    const result = runProgram(node, ['-e', script], { timeout: limit, verbatim: false })
    const readPid = (): number => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0)
    while (!(readPid() > 0) && Date.now() - started < limit) await new Promise((r) => setTimeout(r, 25))
    const pid = readPid()
    expect(pid, 'the child started and wrote its pid before the limit').toBeGreaterThan(0)
    expect(alive(pid)).toBe(true)
    expect(await result).toBeNull()
    expect(Date.now() - started).toBeLessThan(limit + 3_000)
    const deadline = Date.now() + 3_000
    while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50))
    expect(alive(pid)).toBe(false)
  }, 20_000)

  it('returns null for a file that does not exist', async () => {
    expect(await runProgram(join(scratch, 'no-such-program'), ['--version'], opts)).toBeNull()
  })

  it('returns null when starting it throws synchronously', async () => {
    // A NUL byte in the file name makes execFile throw before any process starts.
    expect(await runProgram('bad\u0000name', ['--version'], opts)).toBeNull()
  })
})
