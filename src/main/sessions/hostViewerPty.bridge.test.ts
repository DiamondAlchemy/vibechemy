import { removeHostTestDirectory, trackPanePids } from '../sessionhost/fixtures/teardown'
/**
 * End-to-end tests running the real `PtyBridge` with `createHostViewerPty` supplied via
 * `PtyBridge`'s injected viewer factory against a live `SessionHost` server and real Node
 * fixtures (`process.execPath`), with zero tmux and zero `node-pty` mocks. Runs on every
 * platform, Windows included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionClient } from '../sessionhost/client'
import { startServer, type RunningServer } from '../sessionhost/server'
import { createHostTmuxApi } from './hostTmuxApi'
import { createHostViewerPty } from './hostViewerPty'
import { PtyBridge, type PtyExitSnapshot } from './PtyBridge'

const FIXTURE_SOURCE = `
import { appendFileSync, writeSync } from 'node:fs'

const mode = process.argv[2]
const logFile = process.env.MC_LOG_FILE

function log(line) {
  if (logFile) appendFileSync(logFile, line + '\\n')
}

if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()

if (mode === 'interactive') {
  const reportSize = () => {
    const dim = process.stdout.columns + 'x' + process.stdout.rows
    log('SIZE:' + dim)
    process.stdout.write('DIM=' + dim + '\\r\\n')
  }
  reportSize()
  process.stdout.on('resize', reportSize)
  process.stdin.on('data', (chunk) => {
    const s = chunk.toString('utf8')
    log('IN:' + chunk.toString('hex'))
    process.stdout.write('ECHO:' + s + '\\r\\n')
    if (s.includes('QUIT')) {
      writeSync(1, 'GOODBYE_TAIL\\r\\n')
      process.exit(9)
    }
  })
  setInterval(() => {}, 1 << 30)
}
`

async function waitFor(probe: () => boolean | Promise<boolean>, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('real PtyBridge over createHostViewerPty (real session host, no tmux)', { timeout: 30000 }, () => {
  let panePids: () => number[]
  let dir: string
  let socket: string
  let token: string
  let server: RunningServer | undefined
  let controlClient: SessionClient | undefined
  let extraClients: SessionClient[] = []
  let bridge: PtyBridge | undefined
  let fixturePath: string

  beforeEach(async () => {
    panePids = trackPanePids()
    dir = mkdtempSync(join(tmpdir(), 'mc-bridge-host-'))
    socket = process.platform === 'win32' ? `\\\\.\\pipe\\vc-bridge-${randomUUID()}` : join(dir, 'p', 's')
    token = randomUUID()
    server = undefined
    controlClient = undefined
    extraClients = []
    bridge = undefined
    server = await startServer({ socket, token })
    controlClient = await SessionClient.connect(socket, token)
    fixturePath = join(dir, 'fixture.mjs')
    writeFileSync(fixturePath, FIXTURE_SOURCE, 'utf8')
  })

  afterEach(async () => {
    bridge?.disposeAll()
    for (const c of extraClients) c.close()
    controlClient?.close()
    await server?.close()
    await removeHostTestDirectory(dir, panePids())
  })

  async function spawnInteractive(name: string, logFile: string): Promise<void> {
    await controlClient!.request({
      op: 'create',
      name,
      cols: 50,
      rows: 12,
      launch: {
        file: process.execPath,
        args: [fixturePath, 'interactive'],
        cwd: dir,
        env: { MC_LOG_FILE: logFile },
        unsetEnv: []
      }
    })
    await controlClient!.request({ op: 'release', name })
  }

  function readLog(logFile: string): string[] {
    return existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : []
  }

  it('attaches, streams output, writes input, resizes, and detaches cleanly without killing the session', async () => {
    const logFile = join(dir, 'lifecycle.log')
    await spawnInteractive('bridge_life', logFile)
    const api = createHostTmuxApi(controlClient!)

    const received: Array<{ id: string; data: string; viewerId: string }> = []
    const exits: Array<{ id: string; snapshot: PtyExitSnapshot }> = []
    bridge = new PtyBridge(
      (id, data, viewerId) => received.push({ id, data, viewerId }),
      (id, snapshot) => exits.push({ id, snapshot }),
      () => Date.now(),
      (name) => api.isPaneLive(name),
      undefined,
      (name, cols, rows) => createHostViewerPty(controlClient!, name, { cols, rows })
    )

    expect(bridge.attach('s1', 'bridge_life', 72, 20, 'v1')).toEqual({ ok: true })
    await waitFor(
      () =>
        received
          .map((r) => r.data)
          .join('')
          .includes('DIM=72x20'),
      'attach snapshot + size'
    )
    expect(received.every((r) => r.id === 's1' && r.viewerId === 'v1')).toBe(true)
    expect(bridge.lastActivityAt('s1')).toBeGreaterThan(0)

    bridge.write('s1', 'hello-bridge')
    await waitFor(
      () =>
        received
          .map((r) => r.data)
          .join('')
          .includes('ECHO:hello-bridge'),
      'write echo'
    )
    expect(readLog(logFile)).toContain(`IN:${Buffer.from('hello-bridge', 'utf8').toString('hex')}`)

    bridge.resize('s1', 96, 28)
    await waitFor(() => readLog(logFile).at(-1) === 'SIZE:96x28', 'resize 96x28')

    // Deliberate detach resolves cleanly, leaves the session alive, and never reports an exit.
    await bridge.detach('s1')
    expect(await api.isPaneLive('bridge_life')).toBe(true)
    expect(exits).toEqual([])
    expect(bridge.lastActivityAt('s1')).toBeUndefined()
  })

  it('reports exit with rendered tail when the program exits or the session is killed (no self-heal)', async () => {
    const logA = join(dir, 'exit-a.log')
    const logB = join(dir, 'exit-b.log')
    await spawnInteractive('bridge_prog_exit', logA)
    await spawnInteractive('bridge_sess_kill', logB)
    const api = createHostTmuxApi(controlClient!)

    let healScheduled = 0
    const received: Record<string, string> = { a: '', b: '' }
    const exits: Array<{ id: string; snapshot: PtyExitSnapshot }> = []
    bridge = new PtyBridge(
      (id, data) => {
        received[id] = (received[id] ?? '') + data
      },
      (id, snapshot) => exits.push({ id, snapshot }),
      () => Date.now(),
      (name) => api.isPaneLive(name),
      () => {
        healScheduled++
      },
      (name, cols, rows) => createHostViewerPty(controlClient!, name, { cols, rows })
    )

    expect(bridge.attach('a', 'bridge_prog_exit', 80, 24, 'va')).toEqual({ ok: true })
    expect(bridge.attach('b', 'bridge_sess_kill', 80, 24, 'vb')).toEqual({ ok: true })
    await waitFor(() => received.a.includes('DIM=80x24') && received.b.includes('DIM=80x24'), 'both attached')

    // 1. Program exits naturally with code 9.
    bridge.write('a', 'QUIT')
    await waitFor(() => exits.some((e) => e.id === 'a'), 'program exit reported by PtyBridge')
    const exitA = exits.find((e) => e.id === 'a')!
    expect(exitA.snapshot.exitCode).toBe(9)
    expect(exitA.snapshot.output).toContain('GOODBYE_TAIL')
    expect(healScheduled).toBe(0)

    // 2. Session killed externally on the host.
    await api.killSession('bridge_sess_kill')
    await waitFor(() => exits.some((e) => e.id === 'b'), 'session kill reported by PtyBridge')
    const exitB = exits.find((e) => e.id === 'b')!
    expect(exitB.snapshot.exitCode).toBe(1)
    expect(exitB.snapshot.output).toContain('DIM=80x24')
    expect(healScheduled).toBe(0)
  })

  it('self-heals at the last resized geometry when the viewer stream drops while the session stays live', async () => {
    const logFile = join(dir, 'heal.log')
    await spawnInteractive('bridge_heal', logFile)
    const api = createHostTmuxApi(controlClient!)

    const viewerClient1 = await SessionClient.connect(socket, token)
    const viewerClient2 = await SessionClient.connect(socket, token)
    extraClients.push(viewerClient1, viewerClient2)

    let activeViewerClient = viewerClient1
    let spawnCount = 0

    let seen = ''
    const exits: Array<{ id: string; snapshot: PtyExitSnapshot }> = []
    const scheduledHeals: Array<() => void> = []
    bridge = new PtyBridge(
      (_id, data) => {
        seen += data
      },
      (id, snapshot) => exits.push({ id, snapshot }),
      () => Date.now(),
      (name) => api.isPaneLive(name),
      (fn) => {
        scheduledHeals.push(fn)
      },
      (name, cols, rows) => {
        spawnCount++
        return createHostViewerPty(activeViewerClient, name, { cols, rows })
      }
    )

    expect(bridge.attach('heal', 'bridge_heal', 70, 18, 'v-heal')).toEqual({ ok: true })
    await waitFor(() => readLog(logFile).at(-1) === 'SIZE:70x18', 'initial attach 70x18')
    bridge.resize('heal', 90, 26)
    await waitFor(() => readLog(logFile).at(-1) === 'SIZE:90x26', 'resized to 90x26')
    expect(spawnCount).toBe(1)

    // Switch future viewer spawns onto the healthy client, then involuntarily drop viewerClient1.
    activeViewerClient = viewerClient2
    viewerClient1.close()

    // PtyBridge detects involuntary viewer exit while session is still live and schedules a heal.
    await waitFor(() => scheduledHeals.length === 1, 'self-heal scheduled')
    expect(exits).toEqual([])
    expect(await api.isPaneLive('bridge_heal')).toBe(true)

    // Fire the scheduled heal: PtyBridge re-attaches cleanly at the stored 90x26 geometry.
    scheduledHeals.shift()!()
    await waitFor(() => spawnCount === 2, 'second viewer spawned by self-heal')

    bridge.write('heal', 'after-heal')
    await waitFor(() => seen.includes('ECHO:after-heal'), 'output resumed after self-heal')
    expect(exits).toEqual([])
    expect(
      readLog(logFile)
        .filter((l) => l.startsWith('SIZE:'))
        .at(-1)
    ).toBe('SIZE:90x26')
  })

  it('preserves pane state without tombstoning when the entire host connection drops', async () => {
    const logFile = join(dir, 'host-drop.log')
    await spawnInteractive('bridge_host_drop', logFile)
    const droppedClient = await SessionClient.connect(socket, token)
    extraClients.push(droppedClient)
    const droppedApi = createHostTmuxApi(droppedClient)

    let seen = ''
    const exits: Array<{ id: string; snapshot: PtyExitSnapshot }> = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      bridge = new PtyBridge(
        (_id, data) => {
          seen += data
        },
        (id, snapshot) => exits.push({ id, snapshot }),
        () => Date.now(),
        (name) => droppedApi.isPaneLive(name),
        undefined,
        (name, cols, rows) => createHostViewerPty(droppedClient, name, { cols, rows })
      )

      expect(bridge.attach('drop', 'bridge_host_drop', 80, 24, 'v-drop')).toEqual({ ok: true })
      await waitFor(() => seen.includes('DIM=80x24'), 'attached before host drop')

      // Sever the client used by both the viewer and the liveness probe: the host session is still
      // running, and PtyBridge must NOT misclassify an unreachable probe as a session death.
      droppedClient.close()
      await waitFor(() => warn.mock.calls.length > 0, 'liveness probe warning logged')
      expect(exits).toEqual([])
      expect(await createHostTmuxApi(controlClient!).isPaneLive('bridge_host_drop')).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })
})
