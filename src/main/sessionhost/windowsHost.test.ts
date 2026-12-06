import { once } from 'node:events'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { startWindowsHost } from './windowsHost'
import { killTestHost, removeHostTestDirectory } from './fixtures/teardown'

it('exits after returning the PID while the independent child stays alive without a publication marker', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-broker-'))
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  const pids = new Set<number>()
  let broker: ChildProcess
  try {
    const child = await startWindowsHost(
      process.execPath,
      ['-e', 'setInterval(()=>{},60000)'],
      dir,
      process.env,
      stderr,
      5000,
      (pid) => process.kill(pid, 0),
      async (exe, args, cwd) => {
        broker = spawn(exe, args, { cwd, stdio: 'ignore' })
        pids.add(broker.pid!)
        return broker.pid!
      }
    )
    pids.add(child.pid!)
    await expect.poll(() => broker.exitCode, { timeout: 2000 }).toBe(0)
    expect(process.kill(child.pid!, 0)).toBe(true)
    expect(readdirSync(dir)).toEqual(['stderr'])
  } finally {
    for (const pid of pids) killTestHost(pid)
    await removeHostTestDirectory(dir, pids)
  }
})

it('a broker delivered after its ticket expired exits before spawning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-expired-broker-'))
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  let command: string[] = []
  try {
    await expect(
      startWindowsHost(
        process.execPath,
        ['-e', "require('node:fs').writeFileSync('started', '')"],
        dir,
        process.env,
        stderr,
        5000,
        () => false,
        async (_exe, args) => {
          command = args
          throw new Error('WMI timeout')
        }
      )
    ).rejects.toThrow('WMI timeout')
    const delayed = spawn(process.execPath, command, { cwd: dir, stdio: 'ignore' })
    expect((await once(delayed, 'exit'))[0]).toBe(1)
    expect(readdirSync(dir)).toEqual(['stderr'])
    // Without the ticket check the broker spawns, then reports the missing ticket here before it exits.
    expect(readFileSync(stderr, 'utf8')).toBe('')
  } finally {
    await removeHostTestDirectory(dir, [])
  }
})

// One sharing violation (what antivirus does to a file that was just written) on one broker operation.
const failOnce = `
const fs = require('node:fs')
const op = process.env.MC_TEST_FAIL_OP
const real = fs[op]
let failed = false
fs[op] = function (...args) {
  if (!failed) {
    failed = true
    throw Object.assign(new Error(op + ' held'), { code: process.env.MC_TEST_FAIL_CODE })
  }
  return real.apply(this, args)
}
`

// The host records its own PID, so cleanup can end it even when the broker never published it.
const recordingHost = "require('node:fs').writeFileSync(process.pid + '.host', '');setInterval(()=>{},60000)"

async function startWithHeldBrokerFile(op: string, code: string): Promise<{ started: boolean; stderr: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'mc-held-broker-'))
  const preloadDir = mkdtempSync(join(tmpdir(), 'mc-held-preload-'))
  const preload = join(preloadDir, 'fail-once.cjs')
  writeFileSync(preload, failOnce)
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  const pids = new Set<number>()
  try {
    const child = await startWindowsHost(
      process.execPath,
      ['-e', recordingHost],
      dir,
      process.env,
      stderr,
      5000,
      (pid) => {
        try {
          return process.kill(pid, 0)
        } catch {
          return false
        }
      },
      async (exe, args, cwd) => {
        const broker = spawn(exe, ['--require', preload, ...args], {
          cwd,
          stdio: 'ignore',
          env: { ...process.env, MC_TEST_FAIL_OP: op, MC_TEST_FAIL_CODE: code }
        })
        pids.add(broker.pid!)
        return broker.pid!
      }
    ).then(
      (started) => started,
      () => undefined
    )
    if (child) pids.add(child.pid!)
    return { started: child !== undefined && process.kill(child.pid!, 0), stderr: readFileSync(stderr, 'utf8') }
  } finally {
    for (let waited = 0; waited < 2000 && !readdirSync(dir).some((name) => name.endsWith('.host')); waited += 50)
      await new Promise((resolve) => setTimeout(resolve, 50))
    for (const name of readdirSync(dir)) if (name.endsWith('.host')) pids.add(Number.parseInt(name, 10))
    for (const pid of pids) killTestHost(pid)
    await removeHostTestDirectory(dir, pids)
    rmSync(preloadDir, { recursive: true, force: true })
  }
}

it.each([
  ['openSync', 'EBUSY'],
  ['writeFileSync', 'EPERM'],
  ['renameSync', 'EACCES']
])('the broker retries one held %s (%s) and still starts the host', async (op, code) => {
  expect(await startWithHeldBrokerFile(op, code)).toEqual({ started: true, stderr: '' })
})

it('the broker does not retry a failure that is not a sharing violation', async () => {
  expect((await startWithHeldBrokerFile('renameSync', 'EIO')).started).toBe(false)
})

async function replyHeldFor(ms: number, brokerAlive: boolean): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'mc-held-reply-'))
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  const brokerPid = 2 ** 30
  try {
    const child = await startWindowsHost(
      process.execPath,
      [],
      dir,
      process.env,
      stderr,
      5000,
      (pid) => pid !== brokerPid || brokerAlive,
      async () => {
        const reply = stderr + '.ticket.pid'
        writeFileSync(reply, '4242')
        chmodSync(reply, 0)
        setTimeout(() => chmodSync(reply, 0o600), ms)
        return brokerPid
      }
    )
    return child.pid!
  } finally {
    await removeHostTestDirectory(dir, [])
  }
}

// A permission error on read stands in for the sharing violation; Windows cannot deny a read this way.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'keeps polling a reply file that is held, while the broker runs and after it exits',
  async () => {
    expect(await replyHeldFor(150, true)).toBe(4242)
    expect(await replyHeldFor(150, false)).toBe(4242)
  }
)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['the reply the broker renamed its ticket to', true],
  ['both the ticket and the reply', false]
])('retries removing %s when held for a moment after the host started', async (_files, renamed) => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-held-cleanup-'))
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  try {
    const child = await startWindowsHost(
      process.execPath,
      [],
      dir,
      process.env,
      stderr,
      5000,
      () => true,
      async () => {
        if (renamed) renameSync(stderr + '.ticket', stderr + '.ticket.pid')
        writeFileSync(stderr + '.ticket.pid', '4242')
        chmodSync(dir, 0o500)
        setTimeout(() => chmodSync(dir, 0o700), 150)
        return 2 ** 30
      }
    )
    expect(child.pid).toBe(4242)
    expect(readdirSync(dir)).toEqual(['stderr'])
  } finally {
    chmodSync(dir, 0o700)
    await removeHostTestDirectory(dir, [])
  }
})

// The broker publishes its reply, then the folder turns read-only: every removal try fails after the PID is known.
// The reply stays unreadable (polled as held) until the folder is read-only, so the parent cannot
// read the PID and remove the files in between, however the two processes are scheduled.
const holdAfterPublish = `
const fs = require('node:fs')
const path = require('node:path')
const rename = fs.renameSync
fs.renameSync = function (from, to) {
  fs.chmodSync(from, 0)
  rename.call(this, from, to)
  fs.chmodSync(path.dirname(to), 0o500)
  fs.chmodSync(to, 0o600)
}
`

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'returns a started host whose ticket and reply cannot be removed, and logs the leftover',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-held-after-start-'))
    const preloadDir = mkdtempSync(join(tmpdir(), 'mc-held-after-start-preload-'))
    const preload = join(preloadDir, 'hold.cjs')
    writeFileSync(preload, holdAfterPublish)
    const stderr = join(dir, 'stderr')
    writeFileSync(stderr, '')
    const pids = new Set<number>()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const child = await startWindowsHost(
        process.execPath,
        ['-e', recordingHost],
        preloadDir,
        process.env,
        stderr,
        5000,
        (pid) => {
          try {
            return process.kill(pid, 0)
          } catch {
            return false
          }
        },
        async (exe, args, cwd) => {
          const broker = spawn(exe, ['--require', preload, ...args], { cwd, stdio: 'ignore' })
          pids.add(broker.pid!)
          return broker.pid!
        }
      )
      pids.add(child.pid!)
      expect(child.isExited?.()).toBe(false)
      expect(process.kill(child.pid!, 0)).toBe(true)
      expect(readdirSync(dir)).toContain('stderr.ticket.pid')
      expect(warn).toHaveBeenCalledOnce()
      expect(String(warn.mock.calls[0][0])).toContain('stderr.ticket.pid')
    } finally {
      warn.mockRestore()
      chmodSync(dir, 0o700)
      for (const name of readdirSync(preloadDir)) if (name.endsWith('.host')) pids.add(Number.parseInt(name, 10))
      for (const pid of pids) killTestHost(pid)
      await removeHostTestDirectory(dir, pids)
      rmSync(preloadDir, { recursive: true, force: true })
    }
  }
)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
  ['the WMI start fails', 'WMI could not start the session host broker (code 2)'],
  ['the broker exits without publishing', 'Session host broker exited before starting the host']
])('keeps the broker error when %s and the ticket cannot be removed', async (_case, message) => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-held-before-start-'))
  const stderr = join(dir, 'stderr')
  writeFileSync(stderr, '')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await expect(
      startWindowsHost(
        process.execPath,
        [],
        dir,
        process.env,
        stderr,
        5000,
        () => false,
        async () => {
          chmodSync(dir, 0o500)
          if (message.startsWith('WMI')) throw new Error(message)
          return 2 ** 30
        }
      )
    ).rejects.toThrow(message)
    expect(warn).toHaveBeenCalledOnce()
    expect(String(warn.mock.calls[0][0])).toMatch(/stderr\.ticket: .*EACCES/)
  } finally {
    warn.mockRestore()
    chmodSync(dir, 0o700)
    await removeHostTestDirectory(dir, [])
  }
})
