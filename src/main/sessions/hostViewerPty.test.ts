import { removeHostTestDirectory, trackPanePids } from '../sessionhost/fixtures/teardown'
/**
 * Real-server tests for `createHostViewerPty` against a live `SessionHost` server
 * and Node fixtures (`process.execPath`). Runs on every platform, Windows included.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Terminal } from '@xterm/headless'
import { SessionClient } from '../sessionhost/client'
import { startServer, type RunningServer } from '../sessionhost/server'
import { createHostTmuxApi } from './hostTmuxApi'
import { createHostViewerPty, type HostViewerPty } from './hostViewerPty'

const FIXTURE_SOURCE = `
import { appendFileSync, writeSync } from 'node:fs'

const mode = process.argv[2]
const logFile = process.env.MC_LOG_FILE

function log(line) {
  if (logFile) appendFileSync(logFile, line + '\\n')
}

if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()

if (mode === 'stream') {
  for (let i = 1; i <= 10; i++) {
    process.stdout.write('LINE-' + String(i).padStart(4, '0') + '\\r\\n')
  }
  let n = 10
  const timer = setInterval(() => {
    n++
    process.stdout.write('LINE-' + String(n).padStart(4, '0') + '\\r\\n')
    if (n >= 40) clearInterval(timer)
  }, 15)
  setInterval(() => {}, 1 << 30)
} else if (mode === 'raw-in') {
  process.stdout.write('RAW_READY\\r\\n')
  process.stdin.on('data', (chunk) => {
    log(chunk.toString('hex'))
    process.stdout.write('ECHO:' + chunk.toString('hex') + '\\r\\n')
  })
  setInterval(() => {}, 1 << 30)
} else if (mode === 'size') {
  const report = () => {
    const dim = process.stdout.columns + 'x' + process.stdout.rows
    log(dim)
    process.stdout.write('SIZE=' + dim + '\\r\\n')
  }
  report()
  process.stdout.on('resize', report)
  process.stdin.on('data', (chunk) => {
    process.stdout.write('GOT:' + chunk.toString('utf8') + '\\r\\n')
  })
  setInterval(() => {}, 1 << 30)
} else if (mode === 'exit-on-input') {
  const code = Number(process.argv[3] ?? '0')
  process.stdout.write('WAIT_EXIT\\r\\n')
  process.stdin.on('data', () => {
    writeSync(1, 'BYE_CODE=' + code + '\\r\\n')
    process.exit(code)
  })
  setInterval(() => {}, 1 << 30)
} else if (mode === 'die-immediate') {
  const code = Number(process.argv[3] ?? '42')
  writeSync(1, 'FINAL_SCREEN_LINE_1\\r\\nFINAL_SCREEN_LINE_2\\r\\n')
  process.exit(code)
}
`

async function waitFor(probe: () => boolean | Promise<boolean>, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

async function flushTerminal(term: Terminal): Promise<void> {
  await new Promise<void>((resolve) => term.write('', resolve))
}

function readTerminalLines(term: Terminal): string[] {
  const buf = term.buffer.normal
  const out: string[] = []
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i)?.translateToString(true) ?? ''
    if (line.length > 0) out.push(line)
  }
  return out
}

describe('createHostViewerPty (real session host)', { timeout: 30000 }, () => {
  let panePids: () => number[]
  let dir: string
  let socket: string
  let token: string
  let server: RunningServer | undefined
  let client: SessionClient | undefined
  let extraClients: SessionClient[] = []
  let viewers: HostViewerPty[] = []
  let fixturePath: string

  beforeEach(async () => {
    panePids = trackPanePids()
    dir = mkdtempSync(join(tmpdir(), 'vc-host-viewer-'))
    socket = process.platform === 'win32' ? `\\\\.\\pipe\\vc-viewer-${randomUUID()}` : join(dir, 'p', 's')
    token = randomUUID()
    server = undefined
    client = undefined
    extraClients = []
    viewers = []
    server = await startServer({ socket, token })
    client = await SessionClient.connect(socket, token)
    fixturePath = join(dir, 'fixture.mjs')
    writeFileSync(fixturePath, FIXTURE_SOURCE, 'utf8')
  })

  afterEach(async () => {
    for (const v of viewers) v.kill()
    for (const c of extraClients) c.close()
    client?.close()
    await server?.close()
    await removeHostTestDirectory(dir, panePids())
  })

  async function createSession(
    name: string,
    args: string[],
    opts: { cols?: number; rows?: number; env?: Record<string, string>; retain?: boolean } = {}
  ): Promise<void> {
    await client!.request({
      op: 'create',
      name,
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      launch: {
        file: process.execPath,
        args: [fixturePath, ...args],
        cwd: dir,
        env: opts.env ?? {},
        unsetEnv: []
      }
    })
    if (opts.retain === false) {
      await client!.request({ op: 'release', name })
    }
  }

  function trackViewer(v: HostViewerPty): HostViewerPty {
    viewers.push(v)
    return v
  }

  it('delivers snapshot then live output in order with no gap and no repeat while printing', async () => {
    await createSession('stream_sess', ['stream'])
    await waitFor(
      async () => (await client!.request({ op: 'capture', name: 'stream_sess', history: 100 })).includes('LINE-0010'),
      'initial lines before attach'
    )

    const term = new Terminal({ cols: 80, rows: 24, scrollback: 1000, allowProposedApi: true })
    const chunks: string[] = []
    const viewer = trackViewer(createHostViewerPty(client!, 'stream_sess', { cols: 80, rows: 24 }))
    viewer.onData((data) => {
      chunks.push(data)
      term.write(data)
    })

    await waitFor(async () => {
      await flushTerminal(term)
      return readTerminalLines(term).some((l) => l.includes('LINE-0040'))
    }, 'LINE-0040 rendered in viewer')

    await flushTerminal(term)
    const lines = readTerminalLines(term).filter((l) => /^LINE-\d{4}$/.test(l))
    const expected = Array.from({ length: 40 }, (_, i) => `LINE-${String(i + 1).padStart(4, '0')}`)
    expect(lines).toEqual(expected)
    // Snapshot arrived in the first chunk, and subsequent live chunks followed in order.
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks[0]).toContain('LINE-0001')
    expect(chunks.slice(1).join('')).toContain('LINE-0040')
    term.dispose()
  })

  it('forwards written input byte-for-byte (ASCII, control sequences, UTF-8, Buffer, and pre-attach writes)', async () => {
    const logFile = join(dir, 'raw-in.log')
    await createSession('raw_sess', ['raw-in'], { env: { MC_LOG_FILE: logFile } })
    await waitFor(
      async () => (await client!.request({ op: 'capture', name: 'raw_sess', history: 20 })).includes('RAW_READY'),
      'RAW_READY'
    )

    const seen: string[] = []
    const viewer = trackViewer(createHostViewerPty(client!, 'raw_sess', { cols: 80, rows: 24 }))
    viewer.onData((d) => seen.push(d))

    // Write immediately (before attach completes), then after attach completes.
    const preAttach = 'pre\t'
    const payload = 'hi\x1b[A\r\x03café — ❯'
    const rawBuf = Buffer.from([0x1b, 0x5b, 0x42, 0x7a]) // ESC [ B z
    viewer.write(preAttach)

    await waitFor(() => seen.join('').includes('RAW_READY'), 'viewer snapshot')
    viewer.write(payload)
    viewer.write(rawBuf)

    const expectedHex = Buffer.concat([Buffer.from(preAttach, 'utf8'), Buffer.from(payload, 'utf8'), rawBuf]).toString(
      'hex'
    )

    const readHex = (): string => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').join('') : '')

    await waitFor(() => readHex().length >= expectedHex.length, 'all input bytes received')
    expect(readHex()).toBe(expectedHex)
  })

  it('applies initial attach size and subsequent resize calls read back by the program', async () => {
    const logFile = join(dir, 'sizes.log')
    await createSession('size_sess', ['size'], { cols: 40, rows: 10, env: { MC_LOG_FILE: logFile } })
    const readSizes = (): string[] =>
      existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : []
    await waitFor(() => readSizes().at(-1) === '40x10', 'initial session size 40x10')

    const viewer = trackViewer(createHostViewerPty(client!, 'size_sess', { cols: 60, rows: 15 }))
    await waitFor(() => readSizes().at(-1) === '60x15', 'attach size 60x15')

    viewer.resize(100, 30)
    await waitFor(() => readSizes().at(-1) === '100x30', 'resized to 100x30')

    viewer.resize(52, 14)
    await waitFor(() => readSizes().at(-1) === '52x14', 'resized to 52x14')
    expect(readSizes()).toEqual(['40x10', '60x15', '100x30', '52x14'])
  })

  it('sizes two viewers to the smallest dimensions and kill detaches only that viewer', async () => {
    const logFile = join(dir, 'two-viewers.log')
    await createSession('two_sess', ['size'], { cols: 80, rows: 24, env: { MC_LOG_FILE: logFile } })
    const readSizes = (): string[] =>
      existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : []
    await waitFor(() => readSizes().at(-1) === '80x24', 'initial 80x24')

    const seenA: string[] = []
    const seenB: string[] = []
    const exitsA: Array<{ exitCode: number; signal?: number }> = []
    const exitsB: Array<{ exitCode: number; signal?: number }> = []

    const small = trackViewer(createHostViewerPty(client!, 'two_sess', { cols: 40, rows: 12 }))
    small.onData((d) => seenA.push(d))
    small.onExit((e) => exitsA.push(e))
    await waitFor(() => readSizes().at(-1) === '40x12', 'small viewer 40x12')

    const large = trackViewer(createHostViewerPty(client!, 'two_sess', { cols: 110, rows: 36 }))
    large.onData((d) => seenB.push(d))
    large.onExit((e) => exitsB.push(e))
    await waitFor(() => seenB.join('').includes('SIZE=40x12'), 'large viewer snapshot')
    // Smallest viewer wins.
    expect(readSizes().at(-1)).toBe('40x12')

    // Killing the smaller viewer detaches only it, fires its exit ONCE (safe to call twice),
    // leaves the session and the larger viewer alive, and lets the session expand to 110x36.
    small.kill()
    small.kill()
    await waitFor(() => exitsA.length === 1, 'small viewer exit')
    expect(exitsA).toEqual([{ exitCode: 0 }])
    expect(exitsB).toEqual([])
    await waitFor(() => readSizes().at(-1) === '110x36', 'expanded to large viewer 110x36')

    const api = createHostTmuxApi(client!)
    expect(await api.isPaneLive('two_sess')).toBe(true)

    large.write('still-here')
    await waitFor(() => seenB.join('').includes('GOT:still-here'), 'large viewer still live')
    expect(exitsA).toHaveLength(1)
    expect(exitsB).toHaveLength(0)
  })

  it('fires exit once with program code when the session program exits', async () => {
    await createSession('prog_exit', ['exit-on-input', '7'], { retain: false })
    await waitFor(
      async () => (await client!.request({ op: 'capture', name: 'prog_exit', history: 20 })).includes('WAIT_EXIT'),
      'WAIT_EXIT'
    )

    const seen: string[] = []
    const exits: Array<{ exitCode: number; signal?: number }> = []
    const viewer = trackViewer(createHostViewerPty(client!, 'prog_exit', { cols: 80, rows: 24 }))
    viewer.onData((d) => seen.push(d))
    viewer.onExit((e) => exits.push(e))
    await waitFor(() => seen.join('').includes('WAIT_EXIT'), 'viewer attached')

    viewer.write('x')
    await waitFor(() => exits.length === 1, 'program exit event')
    expect(exits).toEqual([{ exitCode: 7 }])
    expect(seen.join('')).toContain('BYE_CODE=7')

    const api = createHostTmuxApi(client!)
    expect(await api.isPaneLive('prog_exit')).toBe(false)
    // Subsequent kill after exit is a safe no-op and never fires exit a second time.
    viewer.kill()
    await new Promise((r) => setTimeout(r, 50))
    expect(exits).toHaveLength(1)
  })

  it('fires exit once when the session is killed on the host', async () => {
    await createSession('killed_sess', ['size'], { retain: false })
    const seen: string[] = []
    const exits: Array<{ exitCode: number; signal?: number }> = []
    const viewer = trackViewer(createHostViewerPty(client!, 'killed_sess', { cols: 80, rows: 24 }))
    viewer.onData((d) => seen.push(d))
    viewer.onExit((e) => exits.push(e))
    await waitFor(() => seen.join('').includes('SIZE=80x24'), 'viewer attached')

    await client!.request({ op: 'kill', name: 'killed_sess' })
    await waitFor(() => exits.length === 1, 'session kill exit event')
    expect(exits).toEqual([{ exitCode: 1 }])

    const api = createHostTmuxApi(client!)
    expect(await api.isPaneLive('killed_sess')).toBe(false)
  })

  it('fires exit once when the connection to the host drops (client drop and server shutdown)', async () => {
    await createSession('drop_sess', ['size'], { retain: false })
    const viewerClient = await SessionClient.connect(socket, token)
    extraClients.push(viewerClient)

    const seen: string[] = []
    const exits: Array<{ exitCode: number; signal?: number }> = []
    const viewer = trackViewer(createHostViewerPty(viewerClient, 'drop_sess', { cols: 80, rows: 24 }))
    viewer.onData((d) => seen.push(d))
    viewer.onExit((e) => exits.push(e))
    await waitFor(() => seen.join('').includes('SIZE=80x24'), 'viewer attached')

    // 1. Sever only the viewer client's connection while the host server and session remain alive.
    viewerClient.close()
    await waitFor(() => exits.length === 1, 'client connection drop exit event')
    expect(exits).toEqual([{ exitCode: 1 }])

    const api = createHostTmuxApi(client!)
    expect(await api.isPaneLive('drop_sess')).toBe(true)

    // 2. Attach a second viewer and shut down the host server itself.
    const seen2: string[] = []
    const exits2: Array<{ exitCode: number; signal?: number }> = []
    const viewer2 = trackViewer(createHostViewerPty(client!, 'drop_sess', { cols: 80, rows: 24 }))
    viewer2.onData((d) => seen2.push(d))
    viewer2.onExit((e) => exits2.push(e))
    await waitFor(() => seen2.join('').includes('SIZE=80x24'), 'second viewer attached')

    await server!.close()
    server = undefined
    await waitFor(() => exits2.length === 1, 'server shutdown exit event')
    expect(exits2).toEqual([{ exitCode: 1 }])
  })

  it('delivers the last screen then exit when attaching to an already-dead retained session', async () => {
    await createSession('dead_sess', ['die-immediate', '42'], { retain: true })
    await waitFor(async () => {
      const info = (await client!.request({ op: 'census' })).find((s) => s.name === 'dead_sess')
      return info?.dead === true
    }, 'dead_sess to die')

    const order: string[] = []
    let captured = ''
    const exits: Array<{ exitCode: number; signal?: number }> = []
    const viewer = trackViewer(createHostViewerPty(client!, 'dead_sess', { cols: 80, rows: 24 }))
    viewer.onData((d) => {
      order.push('data')
      captured += d
    })
    viewer.onExit((e) => {
      order.push('exit')
      exits.push(e)
    })

    await waitFor(() => exits.length === 1, 'dead session exit')
    expect(exits).toEqual([{ exitCode: 42 }])
    expect(captured).toContain('FINAL_SCREEN_LINE_1')
    expect(captured).toContain('FINAL_SCREEN_LINE_2')
    expect(order[0]).toBe('data')
    expect(order.at(-1)).toBe('exit')
    expect(order.filter((o) => o === 'exit')).toHaveLength(1)
  })

  it('fires exit once with code 1 when attaching to a nonexistent session', async () => {
    const exits: Array<{ exitCode: number; signal?: number }> = []
    const viewer = trackViewer(createHostViewerPty(client!, 'no_such_session', { cols: 80, rows: 24 }))
    viewer.onExit((e) => exits.push(e))

    await waitFor(() => exits.length === 1, 'unknown session exit')
    expect(exits).toEqual([{ exitCode: 1 }])
  })
})
