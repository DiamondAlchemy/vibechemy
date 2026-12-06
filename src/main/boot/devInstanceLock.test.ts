import { afterEach, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { buildSync } from 'esbuild'
import {
  acquireDevInstanceLock,
  devInstanceLockAddress,
  devInstanceRefusal,
  type DevLockResult
} from './devInstanceLock'
import { resolveInstance } from './instancePlan'
import { loadOrCreateToken, startMcpServer } from '../mcp/server'
import { writeOrchestratorConfig } from '../orchestrator/setup'
import type { ControlPlane } from '../control/ControlPlane'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mc-devlock-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function held(result: DevLockResult): DevLockResult & { ok: true } {
  expect(result).toMatchObject({ ok: true })
  const ok = result as DevLockResult & { ok: true }
  cleanups.push(() => ok.release())
  return ok
}

describe('devInstanceLockAddress', () => {
  it('is a kernel-locked file under the home folder on macOS', () => {
    expect(devInstanceLockAddress('darwin', { home: '/home/operator', uid: 501, username: 'operator' })).toBe(
      '/home/operator/.vibechemy/dev-instance.lock'
    )
  })

  it('is a per-uid abstract socket on Linux, with no file to go stale', () => {
    expect(devInstanceLockAddress('linux', { home: '/home/a', uid: 1000, username: 'a' })).toBe(
      '\0vibechemy-dev-instance-1000'
    )
  })

  it('is a named pipe keyed by a hash of the unsanitised domain and user name on Windows', () => {
    const win = (username: string, domain: string): string =>
      devInstanceLockAddress('win32', { home: `C:\\Profiles\\${username}`, uid: -1, username, domain })
    const expected = `\\\\.\\pipe\\vibechemy-dev-instance-${createHash('sha256').update('PC\\someone').digest('hex').slice(0, 32)}`
    expect(win('someone', 'PC')).toBe(expected)
    expect(win('someone', 'PC')).toBe(win('someone', 'PC'))
    expect(win('Dev A', 'PC')).not.toBe(win('Dev_A', 'PC'))
    expect(win('someone', 'PC')).not.toBe(win('someone', 'WORK'))
    expect(win('Dev A', 'PC')).toMatch(/^\\\\\.\\pipe\\vibechemy-dev-instance-[0-9a-f]{32}$/)
  })

  it('does not depend on the port or the backend flavour', () => {
    const user = { home: '/home/operator', uid: 501, username: 'operator' }
    expect(devInstanceLockAddress('darwin', user)).toBe(devInstanceLockAddress('darwin', { ...user }))
    expect(devInstanceLockAddress.length).toBeLessThanOrEqual(2)
  })
})

describe('devInstanceRefusal', () => {
  it('names the holding flavour and pid when the holder said who it is', () => {
    const tmux = devInstanceRefusal({ ok: false, reason: 'held', owner: { backend: 'tmux', pid: 4242 } }, 'darwin')
    expect(tmux.title).toBe('Vibechemy dev is already running')
    expect(tmux.message).toContain('the dev app on tmux (npm run dev), pid 4242')
    expect(tmux.message).toContain('whichever backend it uses')
    expect(tmux.message).toContain('Nothing was written.')
    const host = devInstanceRefusal({ ok: false, reason: 'held', owner: { backend: 'host', pid: 7 } }, 'darwin')
    expect(host.message).toContain('the dev app on the session host (MC_SESSION_BACKEND=host), pid 7')
    const win = devInstanceRefusal({ ok: false, reason: 'held', owner: { backend: 'host', pid: 9 } }, 'win32')
    expect(win.message).toContain('the dev app, pid 9')
  })

  it('stays generic when the holder could not be identified, and reports a lock error as such', () => {
    expect(devInstanceRefusal({ ok: false, reason: 'held', owner: null }, 'darwin').message).toContain(
      'Another Vibechemy development instance appears to be running.'
    )
    const error = devInstanceRefusal({ ok: false, reason: 'error', error: 'EACCES: permission denied' }, 'darwin')
    expect(error.title).toBe('Vibechemy dev could not start')
    expect(error.message).toContain('EACCES: permission denied')
    expect(error.message).toContain('Nothing was written.')
  })
})

describe.skipIf(process.platform !== 'darwin')('acquireDevInstanceLock on macOS (kernel file lock)', () => {
  const lockIn = (root: string): string => join(root, 'nested', 'dev-instance.lock')

  it('admits one dev instance and refuses the other flavour while it holds the lock, in both orders', async () => {
    const address = lockIn(tempRoot())
    const first = held(await acquireDevInstanceLock({ address, backend: 'tmux', platform: 'darwin' }))
    expect(await acquireDevInstanceLock({ address, backend: 'host', platform: 'darwin' })).toEqual({
      ok: false,
      reason: 'held',
      owner: { backend: 'tmux', pid: process.pid }
    })
    await first.release()
    held(await acquireDevInstanceLock({ address, backend: 'host', platform: 'darwin' }))
    expect(await acquireDevInstanceLock({ address, backend: 'tmux', platform: 'darwin' })).toEqual({
      ok: false,
      reason: 'held',
      owner: { backend: 'host', pid: process.pid }
    })
  })

  it('admits exactly one of several simultaneous cold starts, in this process and across processes', async () => {
    const root = tempRoot()
    const address = lockIn(root)
    const results = await Promise.all(
      ['tmux', 'host', 'tmux', 'host'].map((backend) =>
        acquireDevInstanceLock({ address, backend: backend as 'tmux' | 'host', platform: 'darwin' })
      )
    )
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    for (const r of results.filter((x) => x.ok)) await (r as DevLockResult & { ok: true }).release()

    const racers = await Promise.all([0, 1, 2, 3, 4].map(() => runOnce(root, address, 'darwin')))
    expect(racers.filter((r) => r.ok)).toHaveLength(1)
  })

  it('is released by the operating system when the holder dies without cleanup, even if its child lives on', async () => {
    const root = tempRoot()
    const address = lockIn(root)
    const holder = await childHolder(root, address, 'darwin', true)
    expect(await acquireDevInstanceLock({ address, backend: 'host', platform: 'darwin' })).toEqual({
      ok: false,
      reason: 'held',
      owner: { backend: 'tmux', pid: holder.pid }
    })
    await kill9(holder)
    expect(existsSync(address)).toBe(true)
    held(await acquireDevInstanceLock({ address, backend: 'host', platform: 'darwin' }))
  })

  it('reports a lock that cannot be taken as an error, not as admission', async () => {
    const root = tempRoot()
    writeFileSync(join(root, 'nested'), '')
    expect(await acquireDevInstanceLock({ address: lockIn(root), backend: 'tmux', platform: 'darwin' })).toMatchObject({
      ok: false,
      reason: 'error'
    })
  })

  it('names the path and the permission needed when the lock file is not writable, with no holder', async () => {
    const address = lockIn(tempRoot())
    mkdirSync(join(address, '..'), { recursive: true })
    writeFileSync(address, '')
    chmodSync(address, 0o400)
    const result = await acquireDevInstanceLock({ address, backend: 'tmux', platform: 'darwin' })
    expect(result).toMatchObject({ ok: false, reason: 'error', code: 'EACCES', path: address })
    const refusal = devInstanceRefusal(result as Exclude<DevLockResult, { ok: true }>, 'darwin')
    expect(refusal.title).toBe('Vibechemy dev could not start')
    expect(refusal.message).toContain(`could not open its development instance lock at ${address}`)
    expect(refusal.message).toContain('needs read and write permission on that file for your user')
    expect(refusal.message).toContain(`chmod u+rw '${address}'`)
    expect(refusal.message).toContain('Nothing was written.')
    chmodSync(address, 0o600)
    held(await acquireDevInstanceLock({ address, backend: 'tmux', platform: 'darwin' }))
  })

  it("two simultaneous cold dev starts: the loser writes nothing and the winner's config still authenticates", async () => {
    await coldStartRegression(lockIn(tempRoot()), 'darwin')
  })
})

describe('acquireDevInstanceLock with a socket (Linux abstract socket, Windows named pipe)', () => {
  const platform: NodeJS.Platform = process.platform === 'win32' ? 'win32' : 'linux'
  const socketAddress = (): string =>
    process.platform === 'win32'
      ? `\\\\.\\pipe\\vc-devlock-test-${randomBytes(6).toString('hex')}`
      : process.platform === 'linux'
        ? `\0mc-devlock-test-${randomBytes(6).toString('hex')}`
        : join(tempRoot(), 'dev.sock')

  it('admits one dev instance and refuses the other flavour while it holds the lock, in both orders', async () => {
    const address = socketAddress()
    const first = held(await acquireDevInstanceLock({ address, backend: 'tmux', platform }))
    expect(await acquireDevInstanceLock({ address, backend: 'host', platform })).toEqual({
      ok: false,
      reason: 'held',
      owner: { backend: 'tmux', pid: process.pid }
    })
    await first.release()
    held(await acquireDevInstanceLock({ address, backend: 'host', platform }))
    expect(await acquireDevInstanceLock({ address, backend: 'tmux', platform })).toEqual({
      ok: false,
      reason: 'held',
      owner: { backend: 'host', pid: process.pid }
    })
  })

  it('admits exactly one of several simultaneous cold starts', async () => {
    const address = socketAddress()
    const results = await Promise.all(
      ['tmux', 'host', 'tmux', 'host', 'tmux'].map((backend) =>
        acquireDevInstanceLock({ address, backend: backend as 'tmux' | 'host', platform })
      )
    )
    const winners = results.filter((r) => r.ok)
    expect(winners).toHaveLength(1)
    held(winners[0])
  })

  it('refuses, unidentified, when a live listener that is not ours holds the address', async () => {
    const address = socketAddress()
    const foreign = createServer((s) => s.end())
    await new Promise<void>((ok) => foreign.listen(address, ok))
    cleanups.push(() => new Promise<void>((ok) => foreign.close(() => ok())))
    expect(await acquireDevInstanceLock({ address, backend: 'tmux', platform })).toEqual({
      ok: false,
      reason: 'held',
      owner: null
    })
  })

  it.skipIf(process.platform === 'darwin')(
    'is released by the operating system when the holder dies without cleanup',
    async () => {
      const root = tempRoot()
      const address = socketAddress()
      const holder = await childHolder(root, address, platform, false)
      expect(await acquireDevInstanceLock({ address, backend: 'host', platform })).toEqual({
        ok: false,
        reason: 'held',
        owner: { backend: 'tmux', pid: holder.pid }
      })
      await kill9(holder)
      held(await acquireDevInstanceLock({ address, backend: 'host', platform }))
    }
  )

  it("two simultaneous cold dev starts: the loser writes nothing and the winner's config still authenticates", async () => {
    await coldStartRegression(socketAddress(), platform)
  })
})

// --- helpers ---------------------------------------------------------------------------------

async function coldStartRegression(address: string, platform: NodeJS.Platform): Promise<void> {
  const root = tempRoot()
  const homeBase = join(root, 'home', '.vibechemy')
  const plans = [resolveInstance('darwin', false, {}), resolveInstance('darwin', false, { MC_SESSION_BACKEND: 'host' })]
  for (const plan of plans) mkdirSync(join(root, plan.identity.userDataDirName))
  const tokens = plans.map((plan) => loadOrCreateToken(join(root, plan.identity.userDataDirName, 'mcp-token')))
  expect(tokens[0]).not.toBe(tokens[1])

  const locks = await Promise.all(
    plans.map((plan) => acquireDevInstanceLock({ address, backend: plan.backend, platform }))
  )
  expect(locks.filter((l) => l.ok)).toHaveLength(1)
  const winner = locks.findIndex((l) => l.ok)
  held(locks[winner])

  const handle = await startMcpServer({ cp: {} as ControlPlane, token: tokens[winner], port: 0 })
  cleanups.push(() => handle.stop())
  let config = ''
  for (const [i, plan] of plans.entries()) {
    if (!locks[i].ok) continue
    config = writeOrchestratorConfig(homeBase, tokens[i], handle.url, plan.identity.orchestratorDirName).mcpConfig
  }
  // The loser rereads the winner's config: still the winner's token, still accepted.
  expect(bearerIn(config)).toBe(tokens[winner])
  expect(await initializeStatus(handle.url, bearerIn(config))).toBe(200)
}

const bearerIn = (file: string): string => /Bearer ([^"\s]+)/.exec(readFileSync(file, 'utf8'))![1]

async function initializeStatus(url: string, token: string): Promise<number> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream'
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } }
    })
  })
  await res.body?.cancel()
  return res.status
}

function holderBundle(root: string): string {
  const bundle = join(root, 'devInstanceLock.cjs')
  if (existsSync(bundle)) return bundle
  buildSync({
    entryPoints: [resolve('src/main/boot/devInstanceLock.ts')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    logLevel: 'silent'
  })
  return bundle
}

function lockScript(root: string, address: string, platform: NodeJS.Platform, body: string): string {
  return `const m = require(${JSON.stringify(holderBundle(root))})
m.acquireDevInstanceLock({ address: ${JSON.stringify(address)}, backend: 'tmux', platform: ${JSON.stringify(platform)} }).then((r) => {
${body}
})`
}

async function runOnce(root: string, address: string, platform: NodeJS.Platform): Promise<{ ok: boolean }> {
  const child = spawn(
    process.execPath,
    [
      '-e',
      lockScript(
        root,
        address,
        platform,
        "  process.stdout.write(JSON.stringify({ ok: r.ok }) + '\\n')\n  setTimeout(() => process.exit(0), 300)"
      )
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  cleanups.push(() => kill9(child))
  const line = await new Promise<string>((ok) => child.stdout!.once('data', (d) => ok(String(d))))
  return JSON.parse(line)
}

async function childHolder(
  root: string,
  address: string,
  platform: NodeJS.Platform,
  withGrandchild: boolean
): Promise<ChildProcess & { pid: number }> {
  const grandchild = withGrandchild
    ? "  const g = require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore', detached: true }); g.unref()\n  process.stdout.write(JSON.stringify({ ok: r.ok, grandchild: g.pid }) + '\\n')"
    : "  process.stdout.write(JSON.stringify({ ok: r.ok }) + '\\n')"
  const child = spawn(
    process.execPath,
    ['-e', lockScript(root, address, platform, `${grandchild}\n  setInterval(() => {}, 1 << 30)`)],
    { stdio: ['ignore', 'pipe', 'inherit'] }
  )
  cleanups.push(() => kill9(child))
  const line = await new Promise<string>((ok, fail) => {
    child.stdout!.once('data', (d) => ok(String(d)))
    child.once('exit', (code) => fail(new Error(`holder exited ${code}`)))
  })
  const reply = JSON.parse(line) as { ok: boolean; grandchild?: number }
  expect(reply.ok).toBe(true)
  if (reply.grandchild) {
    const pid = reply.grandchild
    cleanups.push(() => {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* already gone */
      }
    })
  }
  return child as ChildProcess & { pid: number }
}

async function kill9(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((ok) => {
    child.once('exit', () => ok())
    child.kill('SIGKILL')
  })
}
