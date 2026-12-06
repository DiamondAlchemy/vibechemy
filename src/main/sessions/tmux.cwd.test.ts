import { beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import * as tmux from './tmux'
vi.mock('./tmuxClipboard', () => ({ resolveClipboardCommand: async () => 'pbcopy' }))

beforeEach(() => {
  tmux.setTmuxSocket('mc-audit-cwd-unit')
  exec.mockReset().mockResolvedValue({ stdout: '', stderr: '' })
})

function launches(): string[][] {
  return exec.mock.calls
    .map((call) => call[1] as string[])
    .filter((args) => args.includes('new-session') || args.includes('respawn-pane'))
}

// The tmux launch command uses POSIX paths and /bin/sh.
describe.skipIf(process.platform === 'win32')('tmux launch cwd', () => {
  it.each([
    ['/tmp/plain', '/tmp/plain'],
    ['/tmp/two words', "'/tmp/two words'"],
    ["/tmp/Operator's work", "'/tmp/Operator'\\''s work'"],
    ['/tmp/日本語 café', "'/tmp/日本語 café'"],
    ['relative/work', resolve('relative/work')]
  ])('prefixes every launch handoff with an absolute, quoted cd: %s', async (cwd, quoted) => {
    const command = 'exec env MC_TEST=value /bin/sleep 120'
    await tmux.newDetachedSession('normal', cwd, command)
    await tmux.newDetachedSession('retained', cwd, command, true)
    // The same exact-pane helper handles both account-switch relaunch and rollback.
    await tmux.respawnPane('%7', cwd, command)
    const calls = launches()
    expect(calls).toHaveLength(4)
    expect(calls.map((args) => args.at(-1))).toEqual([
      `cd -- ${quoted} && ${command}`,
      `cd -- ${quoted} && exec /bin/sleep 2147483647`,
      `cd -- ${quoted} && ${command}`,
      `cd -- ${quoted} && ${command}`
    ])
    for (const args of calls) expect(args[args.indexOf('-c') + 1]).toBe(cwd)
  })

  it('executes the quoted cwd literally through the shell, including metacharacters', async () => {
    const cwd = mkdtempSync(join(tmpdir(), "mc-audit space ' 日本語 $HOME `id` ; "))
    try {
      await tmux.newDetachedSession('quoted', cwd, 'exec /bin/pwd -P')
      const command = launches()[0].at(-1)!
      expect(command).toMatch(/^cd -- /)
      expect(execFileSync('/bin/sh', ['-c', command], { cwd: homedir(), encoding: 'utf8' }).trim()).toBe(
        execFileSync('/bin/pwd', ['-P'], { cwd, encoding: 'utf8' }).trim()
      )
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('does not run the program when the requested directory has disappeared', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'mc-audit-missing-'))
    rmSync(cwd, { recursive: true })
    await tmux.newDetachedSession('missing', cwd, 'printf SHOULD_NOT_RUN')
    let output = ''
    try {
      output = execFileSync('/bin/sh', ['-c', launches()[0].at(-1)!], {
        cwd: homedir(),
        encoding: 'utf8',
        stdio: 'pipe'
      })
    } catch (error) {
      expect((error as { stdout: string }).stdout).toBe('')
      return
    }
    expect.fail(`Launched from the wrong cwd: ${output}`)
  })
})

it('runs all tmux CLI calls from home and preserves timeout and buffer options', async () => {
  let submitted = false
  exec.mockImplementation((_file: string, args: string[], _options, callback) => {
    if (callback) return { stdin: { on: () => {}, end: () => callback(null) } }
    if (args.includes('Enter')) submitted = true
    if (args.includes('#{pane_dead} #{session_name}')) return Promise.resolve({ stdout: '0 normal\n', stderr: '' })
    return Promise.resolve({
      stdout: args.includes('#{pane_dead} #{pane_pid} #{pane_id}')
        ? '0 123 %7'
        : args.includes('#{pane_dead}')
          ? '0'
          : args.includes('capture-pane')
            ? submitted
              ? '❯ '
              : '❯ literal task'
            : '',
      stderr: ''
    })
  })
  await tmux.hasTmux()
  await tmux.newDetachedSession('normal', '/tmp', 'exec /bin/sleep 120')
  await tmux.newDetachedSession('retained', '/tmp', 'exec /bin/sleep 120', true)
  await tmux.respawnPane('%7', '/tmp', 'exec /bin/sleep 120')
  await tmux.releaseStartupOutput('normal')
  await tmux.paneIdentity('normal')
  await tmux.paneStartCommand('%7')
  await tmux.hasSession('normal')
  await tmux.sendKeys('normal', 'literal task')
  await tmux.sendKeysNoEnter('normal', 'literal task')
  await tmux.sendKey('normal', 'Escape')
  await tmux.capturePane('normal')
  await tmux.cancelCopyMode('normal')
  await tmux.listSessions()
  expect(await tmux.listLiveSessions()).toEqual({ ok: true, live: ['normal'] })
  await tmux.killSession('normal')
  for (const [file, , options] of exec.mock.calls) {
    expect(file).toBe('tmux')
    expect(options).toMatchObject({ cwd: homedir() })
  }
  expect(exec.mock.calls.find(([, args]) => args.includes('#{pane_dead} #{pane_pid} #{pane_id}'))?.[2]).toEqual({
    cwd: homedir(),
    timeout: 5000
  })
  expect(exec.mock.calls.find(([, args]) => args.includes('#{pane_start_command}'))?.[2]).toEqual({
    cwd: homedir(),
    maxBuffer: 256 * 1024
  })
})
