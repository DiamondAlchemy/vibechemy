import { afterEach, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:net'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { devPortRefusal, isLoopbackPortTaken } from './devControlPort'
import { acquireDevInstanceLock, type DevLockResult } from './devInstanceLock'
import { resolveInstance } from './instancePlan'
import { loadOrCreateToken, startMcpServer } from '../mcp/server'
import { writeOrchestratorConfig } from '../orchestrator/setup'
import type { ControlPlane } from '../control/ControlPlane'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function listen(port = 0): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}
const portOf = (server: Server): number => (server.address() as { port: number }).port
const close = (server: Server): Promise<void> => new Promise((resolve) => server.close(() => resolve()))

describe('isLoopbackPortTaken', () => {
  it('reports a free port as free and leaves it free', async () => {
    const probe = await listen()
    const port = portOf(probe)
    await close(probe)
    await expect(isLoopbackPortTaken(port, [])).resolves.toBe(false)
    await close(await listen(port))
  })

  it('reports a port held through the whole re-check schedule as taken', async () => {
    const holder = await listen()
    cleanups.push(() => close(holder))
    const started = Date.now()
    await expect(isLoopbackPortTaken(portOf(holder), [20, 20])).resolves.toBe(true)
    expect(Date.now() - started).toBeGreaterThanOrEqual(40)
  })

  it('reports free when a quitting predecessor lets go during the last re-check', async () => {
    const holder = await listen()
    const port = portOf(holder)
    setTimeout(() => void close(holder), 120)
    await expect(isLoopbackPortTaken(port, [50, 200])).resolves.toBe(false)
  })
})

describe('devPortRefusal', () => {
  it('says the port is in use, possibly by an older development build, and that nothing was written', () => {
    const refusal = devPortRefusal(4881, 'darwin')
    expect(refusal.title).toBe('Vibechemy dev is already running')
    expect(refusal.message).toContain('Port 4881, the development control plane, is already in use')
    expect(refusal.message).toContain('possibly by an older development build')
    expect(refusal.message).toContain('lsof -iTCP:4881 -sTCP:LISTEN')
    expect(refusal.message).toContain('Nothing was written.')
  })

  it('gives a Windows command on Windows', () => {
    const refusal = devPortRefusal(4881, 'win32')
    expect(refusal.message).toContain('netstat -ano | findstr :4881')
    expect(refusal.message).not.toContain('lsof')
  })
})

describe('a new dev build beside an older one that knows nothing about the lock', () => {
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

  it("takes the lock, finds the port taken, writes nothing, and the older build's config still authenticates", async () => {
    const root = mkdtempSync(join(tmpdir(), 'mc-devport-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const homeBase = join(root, 'home', '.vibechemy')
    const older = resolveInstance('darwin', false, {})
    const newer = resolveInstance('darwin', false, { MC_SESSION_BACKEND: 'host' })
    for (const plan of [older, newer]) mkdirSync(join(root, plan.identity.userDataDirName))

    // The older build: no lock, its config, its control plane.
    const olderToken = loadOrCreateToken(join(root, older.identity.userDataDirName, 'mcp-token'))
    const handle = await startMcpServer({ cp: {} as ControlPlane, token: olderToken, port: 0 })
    cleanups.push(() => handle.stop())
    const port = Number(new URL(handle.url).port)
    const config = writeOrchestratorConfig(homeBase, olderToken, handle.url, older.identity.orchestratorDirName)

    // The newer build, in index.ts order: the lock, then the port, then (only if both pass) the writers.
    const newerToken = loadOrCreateToken(join(root, newer.identity.userDataDirName, 'mcp-token'))
    const lock: DevLockResult = await acquireDevInstanceLock({
      address:
        process.platform === 'darwin'
          ? join(root, 'dev-instance.lock')
          : process.platform === 'win32'
            ? `\\\\.\\pipe\\vc-devport-test-${randomBytes(6).toString('hex')}`
            : join(root, 'dev.sock'),
      backend: newer.backend,
      platform: process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux'
    })
    expect(lock.ok).toBe(true)
    if (lock.ok) cleanups.push(() => lock.release())
    const portTaken = await isLoopbackPortTaken(port, [])
    expect(portTaken).toBe(true)
    if (lock.ok && !portTaken) {
      writeOrchestratorConfig(homeBase, newerToken, handle.url, newer.identity.orchestratorDirName)
    }

    expect(bearerIn(config.mcpConfig)).toBe(olderToken)
    expect(await initializeStatus(handle.url, bearerIn(config.mcpConfig))).toBe(200)
  })
})
