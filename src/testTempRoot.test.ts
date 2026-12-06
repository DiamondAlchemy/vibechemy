import { expect, inject, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isMainThread } from 'node:worker_threads'
import { tempAtLoad } from './testTempAtLoad'
import { TEMP_ENV_NAMES } from './testTmuxSandbox'

// Where test files allocate their folders: a tmpdir() call at the top level, before any test body.
const atModuleLoad = tmpdir()
const root = inject('testTempRoot')

/** The environment this process was started with, unaffected by later process.env writes. */
function spawnEnvironment(): string[] {
  if (process.platform === 'linux') return readFileSync('/proc/self/environ', 'utf8').split('\0')
  if (process.platform === 'darwin') {
    // macOS ps -E prints the exec-time environment after the command, separated by spaces.
    const line = execFileSync('ps', ['-E', '-ww', '-o', 'command=', '-p', String(process.pid)], {
      encoding: 'utf8'
    })
    return line.trim().split(' ')
  }
  throw new Error(`No reader for a process's spawn environment on ${process.platform}`)
}

it('gives the run a temp root inside the owned run folder', () => {
  expect(root).toBe(join(inject('tmuxTestRoot'), 'tmp'))
  expect(root).toMatch(/mct-/)
})

it('points tmpdir() at the run temp root from the top level of a test file', () => {
  expect(atModuleLoad).toBe(root)
  expect(tmpdir()).toBe(root)
  for (const name of TEMP_ENV_NAMES) expect(process.env[name]).toBe(root)
})

// The proof on every platform, Windows included: src/testTempAtLoad.ts is the first import of src/testSetup.ts,
// so what it recorded predates every other module of the run and the setup file's own body.
it('had the run temp root in tmpdir() and all three names before the first line of module code', () => {
  expect(tempAtLoad).toEqual({ tmpdir: root, TMPDIR: root, TMP: root, TEMP: root })
})

// A second proof from outside the process: its exec-time environment. Only in a forked worker (a thread pool
// runs inside the vitest process, whose own exec environment predates the setup) and only where that
// environment can be read: Linux /proc and macOS ps -E.
it.runIf(isMainThread && (process.platform === 'linux' || process.platform === 'darwin'))(
  'started this fork with the root already in its exec environment',
  () => {
    const environment = spawnEnvironment()
    for (const name of TEMP_ENV_NAMES) expect(environment).toContain(`${name}=${root}`)
  }
)

it('hands the run temp root to a child process started with the default environment', () => {
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      'const e = process.env; process.stdout.write(JSON.stringify([require("os").tmpdir(), e.TMPDIR, e.TMP, e.TEMP]))'
    ],
    { encoding: 'utf8' }
  )
  expect(JSON.parse(output)).toEqual([root, root, root, root])
})
