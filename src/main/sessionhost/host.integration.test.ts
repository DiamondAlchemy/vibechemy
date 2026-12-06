import { execFile, spawn } from 'node:child_process'
import { tracePaneStops } from './fixtures/tracePaneStops'
import { buildTestHost } from './fixtures/buildTestHost'
import { promisify } from 'node:util'
import { listenLocal } from './socket'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { authenticateClient, HostHandshake } from './auth'
import type { Socket } from 'node:net'
import { EventEmitter, once } from 'node:events'
import { createInterface } from 'node:readline'
import { FileEnvError, PROTOCOL_VERSION } from '../../shared/sessionhost/protocol'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Terminal } from '@xterm/headless'
import { startServer } from './server'
import { findOrStartHost } from './launcher'
import { SessionHost } from './core'
import { PendingHandshakes } from './limits'
import { killTestHost, removeHostTestDirectory, trackPanePids } from './fixtures/teardown'
import { SessionClient } from './client'
import type { Launch, Reply, SessionInfo, ViewerEvent } from '../../shared/sessionhost/protocol'

const fixture = fileURLToPath(new URL('./fixtures/program.mjs', import.meta.url))
let dir: string,
  socket: string,
  inputLog: string,
  server: Awaited<ReturnType<typeof startServer>>,
  client: SessionClient
let panePids: () => number[]
const standalonePids = new Set<number>()
const token = 'slice-one-test'
const name = 'pane'
function launch(mode: string): Launch {
  return { file: process.execPath, args: [fixture, mode, inputLog], cwd: dir, env: {}, unsetEnv: [] }
}
const capture = (history = 0): Promise<string> => client.request({ op: 'capture', name, history })
async function create(mode: string, traceTag?: string): Promise<SessionInfo> {
  const spec = launch(mode)
  if (traceTag) spec.args.push(traceTag)
  const info = await client.request({ op: 'create', name, cols: 40, rows: 6, launch: spec })
  if (mode !== 'quiet') await expect.poll(() => capture(), { timeout: 5000 }).toContain('READY')
  return info
}
async function authenticatePeer(peer: Socket, lines: AsyncIterator<string>): Promise<void> {
  await authenticateClient(token, async (line) => {
    peer.write(JSON.stringify(line) + '\n')
    const reply = JSON.parse((await lines.next()).value)
    if (!reply.ok) throw new Error(reply.error)
    return reply.result
  })
}
async function readViewerReply(lines: AsyncIterator<string>, id: number): Promise<Reply> {
  for (;;) {
    const line = await lines.next()
    if (line.done) throw new Error('Viewer disconnected before reply ' + id)
    const frame: ViewerEvent | Reply = JSON.parse(line.value)
    if ('id' in frame && frame.id === id) return frame
  }
}
beforeEach(async () => {
  panePids = trackPanePids()
  standalonePids.clear()
  dir = mkdtempSync(join(tmpdir(), 'sh-'))
  inputLog = join(dir, 'input')
  writeFileSync(inputLog, '')
  socket = process.platform === 'win32' ? '\\\\.\\pipe\\sh-' + randomUUID() : join(dir, 'p', 's')
  server = await startServer({ socket, token })
  client = await SessionClient.connect(socket, token)
})
afterEach(async () => {
  client?.close()
  await server?.close()
  await removeHostTestDirectory(dir, [...standalonePids, ...panePids()])
})
it('delivers exactly one cursor-position reply with no viewer attached', async () => {
  await create('cursor-query')
  const reply = (): string => readFileSync(inputLog, 'utf8')
  await expect.poll(reply, { timeout: 3000 }).toMatch(/\[\d+;\d+R/)
  await new Promise((resolve) => setTimeout(resolve, 500))
  const received = reply()
  expect(received[0]).toBe('\x1b')
  expect(received.slice(1)).toMatch(/^\[\d+;\d+R$/)
  expect(await client.request({ op: 'census' })).toMatchObject([{ viewers: 0 }])
})

it('describe returns the current info and last launch to a reconnected client', async () => {
  const describe = { op: 'describe', name } as const
  const path = join(dir, 'bearer-file')
  writeFileSync(path, 'obvious-fake-reconnect-bearer')
  const envFromFile = { MC_TEST_BEARER: path }
  const original = {
    envFromFile,
    ...launch('plain'),
    file: basename(process.execPath),
    env: { PATH: dirname(process.execPath), TERM: 'as requested' },
    unsetEnv: ['MC_UNUSED_Z', 'MC_UNUSED_A']
  }
  const info = await client.request({ op: 'create', name, cols: 40, rows: 6, launch: original })
  await expect.poll(() => capture(), { timeout: 5000 }).toContain('READY')
  expect(await client.request(describe)).toEqual({ ...info, launch: original })
  const cwd = join(dir, 'replacement cwd')
  mkdirSync(cwd)
  const replacement = {
    ...launch('plain'),
    envFromFile,
    cwd,
    args: [fixture, 'plain', inputLog, '', 'a "quoted" argument']
  }
  await client.request({ op: 'respawn', name, launch: replacement })
  await expect.poll(() => capture(), { timeout: 5000 }).toContain('READY')
  await client.request({ op: 'resize', name, cols: 72, rows: 8 })
  client.close()
  await client.closed
  client = await SessionClient.connect(socket, token)
  const [current] = await client.request({ op: 'census' })
  expect(current).toMatchObject({ serial: info.serial, dead: false, cols: 72, rows: 8 })
  expect(await client.request(describe)).toEqual({ ...current, launch: replacement })
  await expect(client.request({ op: 'describe', name: 'missing' })).rejects.toThrow('Unknown session')
})

it('refuses create and respawn before sending file references to a host without the capability', async () => {
  const accept = HostHandshake.prototype.accept
  const legacy = vi.spyOn(HostHandshake.prototype, 'accept').mockImplementation(function (this: HostHandshake, hello) {
    // Model a v3 peer which ignores the new hello field and signs the original transcript.
    if (hello && typeof hello === 'object' && 'envFromFile' in hello) {
      return accept.call(this, { ...hello, envFromFile: undefined })
    }
    return accept.call(this, hello)
  })
  try {
    client.close()
    client = await SessionClient.connect(socket, token)
    expect(client.hostInfo.envFromFile).toBeUndefined()
    const live = await create('plain')
    const requests = vi.spyOn(SessionHost.prototype, 'run')
    try {
      const spec = { ...launch('plain'), envFromFile: { MC_TEST: join(dir, 'file') } }
      await expect(
        client.request({ op: 'create', name: 'other', cols: 40, rows: 6, launch: spec })
      ).rejects.toBeInstanceOf(FileEnvError)
      await expect(client.request({ op: 'respawn', name, launch: spec })).rejects.toThrow(
        'Choose File > Quit and Close All Panes, then start the app again. This closes every pane.'
      )
      expect(requests).not.toHaveBeenCalled()
      expect(await client.request({ op: 'census' })).toEqual([live])
    } finally {
      requests.mockRestore()
    }
  } finally {
    legacy.mockRestore()
  }
})

it.each([
  ['missing', undefined],
  ['empty', ''],
  ['CRLF', 'obvious-fake\r\n'],
  ['whitespace', ' \t'],
  ['two lines', 'a\nb\n']
] as const)('reports a typed %s file refusal and keeps the previous program', async (_kind, contents) => {
  const live = await create('plain')
  const file = join(dir, 'secret-file')
  if (contents !== undefined) writeFileSync(file, contents)
  const spec = { ...launch('plain'), envFromFile: { MC_TEST: file } }
  const failure = {
    name: 'FileEnvError',
    code: 'env-from-file',
    message: 'Cannot read a nonempty file for MC_TEST: ' + file
  }
  await expect(client.request({ op: 'create', name: 'other', cols: 40, rows: 6, launch: spec })).rejects.toMatchObject(
    failure
  )
  await expect(client.request({ op: 'respawn', name, launch: spec })).rejects.toMatchObject(failure)
  expect(await client.request({ op: 'census' })).toEqual([live])
})

it('survives a client disconnect with the same pid and 300 history rows', async () => {
  const info = await create('history')
  expect(info.pid).toBeGreaterThan(0)
  client.close()
  client = await SessionClient.connect(socket, token)
  expect(await client.request({ op: 'census' })).toEqual([info])
  expect((await capture(500)).split('\n').filter((s) => s.startsWith('history-'))).toEqual(
    Array.from({ length: 300 }, (_, i) => 'history-' + i)
  )
  expect((await capture()).split('\n')).toHaveLength(7)
  if (process.platform !== 'win32') expect(statSync(join(dir, 'p')).mode & 0o777).toBe(0o700)
})
it.each(['plain', 'bracketed'])('delivers %s paste, 64 KiB, raw input and named keys byte for byte', async (mode) => {
  await create(mode)
  const text = 'aλ\nb'
  const large = 'x'.repeat(65536)
  const wrap = (s: string): string => (mode === 'plain' ? s : '\x1b[200~' + s + '\x1b[201~')
  await client.request({ op: 'paste', name, text })
  await client.request({ op: 'paste', name, text: large })
  const raw = 'é\r\n\x1b[D'
  await client.input(name, raw)
  await expect(client.request({ op: 'key', name, key: 'PageDown' })).rejects.toThrow(/unknown key/i)
  for (const key of ['Up', 'Down', 'Left', 'Right', 'Escape', 'Enter', 'Tab', 'Space', '0', 'A']) {
    await client.request({ op: 'key', name, key })
  }
  const arrows = ['A', 'B', 'D', 'C'].map((k) => (mode === 'plain' ? '\x1b[' : '\x1bO') + k).join('')
  const expected = Buffer.from(wrap('aλ\rb') + wrap(large) + raw + arrows + '\x1b\r\t 0A')
  await expect.poll(() => statSync(inputLog).size, { timeout: 5000 }).toBe(expected.length)
  expect(readFileSync(inputLog).equals(expected)).toBe(true)
})
it('delivers replay then live output to two viewers and reads resized dimensions from the program', async () => {
  await create('plain')
  const a: ViewerEvent[] = [],
    b: ViewerEvent[] = []
  const one = await client.attach(name, (e) => a.push(e))
  const two = await client.attach(name, (e) => b.push(e))
  expect(a[0]).toMatchObject({ event: 'snapshot', data: expect.stringContaining('READY') })
  await client.request({ op: 'resize', name, cols: 64, rows: 9 })
  await client.input(name, '!?')
  const live = (events: ViewerEvent[]): string => events.map((e) => (e.event === 'data' ? e.data : '')).join('')
  // The child can handle stdin before its resize notification updates stdout.columns.
  await expect
    .poll(async () => {
      if ([a, b].every((events) => live(events).includes('SIZE 64x9'))) return true
      await client.input(name, '?')
      return false
    })
    .toBe(true)
  expect(a).toEqual(b)
  expect(live(a)).toContain('LIVE OUTPUT')
  one.close()
  two.close()
  await expect.poll(() => client.request({ op: 'census' })).toMatchObject([{ dead: false, viewers: 0 }])
})
it('sizes the terminal from the smallest viewer on each axis', async () => {
  await create('plain')
  const wide: ViewerEvent[] = [],
    narrow: ViewerEvent[] = [],
    observer: ViewerEvent[] = []
  const first = await client.attach(name, (e) => wide.push(e), { cols: 40, rows: 6 })
  const second = await client.attach(name, (e) => narrow.push(e), { cols: 30, rows: 8 })
  const unsized = await client.attach(name, (e) => observer.push(e))
  const dimensions = async (cols: number, rows: number, viewers: number): Promise<void> => {
    await expect.poll(() => client.request({ op: 'census' })).toMatchObject([{ cols, rows, viewers }])
  }
  await dimensions(30, 6, 3)
  expect(narrow[0]).toMatchObject({ event: 'snapshot', cols: 30, rows: 6 })
  expect(observer[0]).toMatchObject({ event: 'snapshot', cols: 30, rows: 6 })
  await expect
    .poll(() => wide.filter((e) => e.event === 'resize').at(-1))
    .toEqual({ event: 'resize', cols: 30, rows: 6 })
  await expect
    .poll(async () => {
      await client.input(name, '?')
      return capture()
    })
    .toContain('SIZE 30x6')

  // The control connection cannot override a sized viewer.
  await client.request({ op: 'resize', name, cols: 120, rows: 24 })
  await dimensions(30, 6, 3)
  await second.resize(80, 24)
  await dimensions(40, 6, 3)
  for (const events of [wide, narrow, observer]) {
    await expect
      .poll(() => events.filter((e) => e.event === 'resize').at(-1))
      .toEqual({ event: 'resize', cols: 40, rows: 6 })
  }
  const resizes = wide.filter((e) => e.event === 'resize').length
  second.close()
  await dimensions(40, 6, 2)
  expect(wide.filter((e) => e.event === 'resize')).toHaveLength(resizes)

  // An unsized viewer becomes a participant on its first resize.
  await unsized.resize(30, 8)
  await dimensions(30, 6, 2)
  unsized.close()
  await dimensions(40, 6, 1)
  const last = await client.attach(name, () => {}, { cols: 30, rows: 8 })
  first.close()
  await dimensions(30, 8, 1)
  last.close()
  await dimensions(30, 8, 0)
  await client.request({ op: 'resize', name, cols: 64, rows: 9 })
  await dimensions(64, 9, 0)
})

it('respawns in place with normal screen, home cursor, reset modes and preserved history on the viewer', async () => {
  const before = await create('history')
  const history = (await capture(400)).slice(0, -(await capture()).length)
  const replay = new Terminal({ cols: 40, rows: 6, allowProposedApi: true, scrollback: 5000 })
  const events: ViewerEvent[] = []
  const view = await client.attach(name, (e) => {
    events.push(e)
    if ('data' in e) replay.write(e.data)
  })
  try {
    await client.input(name, '^')
    await expect.poll(() => capture()).toContain('ALT READY')
    const next = await client.request({ op: 'respawn', name, launch: launch('quiet') })
    expect(next).toMatchObject({ serial: before.serial, viewers: 1 })
    expect(next.pid).toBeGreaterThan(0)
    expect(next.pid).not.toBe(before.pid)
    expect(await capture()).toBe('\n'.repeat(6))
    expect(await capture(400)).toBe(history + '\n'.repeat(6))
    await expect.poll(() => events.some((e) => e.event === 'respawn')).toBe(true)
    await new Promise<void>((r) => replay.write('', r))
    expect(replay.buffer.active.type).toBe('normal')
    expect([replay.buffer.active.cursorX, replay.buffer.active.cursorY]).toEqual([0, 0])
    expect(replay.modes).toMatchObject({
      bracketedPasteMode: false,
      applicationCursorKeysMode: false,
      mouseTrackingMode: 'none'
    })
    await expect.poll(() => readFileSync(inputLog + '.ready', 'utf8')).toBe(String(next.pid))
    await client.input(name, '!')
    await expect.poll(() => capture()).toContain('LIVE OUTPUT')
  } finally {
    view.close()
    replay.dispose()
  }
})
it('retains a readable final screen and exit 7, and release removes a dead or subsequently exited session', async () => {
  for (const releaseFirst of [false, true]) {
    await create('plain')
    const events: ViewerEvent[] = []
    const stream = await client.attach(name, (e) => events.push(e))
    if (releaseFirst) await client.request({ op: 'release', name })
    await client.input(name, '#')
    await expect.poll(() => events.at(-1), { timeout: 5000 }).toMatchObject({ event: 'exit', exitCode: 7 })
    if (!releaseFirst) {
      expect(await client.request({ op: 'census' })).toMatchObject([{ name, dead: true, exitCode: 7 }])
      expect(await capture()).toContain('FINAL SCREEN')
    }
    await client.request({ op: 'release', name })
    expect(await client.request({ op: 'census' })).toEqual([])
    stream.close()
  }
})
it('closes after an invalid host proof having sent only a nonce hello', async () => {
  const received = vi.spyOn(HostHandshake.prototype, 'accept')
  const close = vi.spyOn(SessionClient.prototype, 'close')
  try {
    await expect(SessionClient.connect(socket, 'wrong')).rejects.toThrow(/host proof/i)
    expect(close).toHaveBeenCalledOnce()
    await (close.mock.contexts[0] as SessionClient).closed
    expect(received.mock.calls).toEqual([
      [
        {
          op: 'hello',
          version: PROTOCOL_VERSION,
          folderIdentity: true,
          envFromFile: true,
          nonce: expect.stringMatching(/^[0-9a-f]{64}$/)
        }
      ]
    ])
  } finally {
    received.mockRestore()
    close.mockRestore()
  }
  await expect(startServer({ socket, token })).rejects.toThrow(/in use|EADDRINUSE/i)
  expect(await client.request({ op: 'census' })).toEqual([])
})
it('kills twenty real children, including repeat kills, ending with an empty census', async () => {
  const trace = process.env.MC_TEST_KILL_TRACE ? tracePaneStops(process.env.MC_TEST_KILL_TRACE) : undefined
  const pids: number[] = []
  try {
    for (let i = 0; i < 20; i++) {
      const info = await create('plain', trace?.tag(i))
      pids.push(info.pid!)
      trace?.begin(info.pid)
      await client.request({ op: 'kill', name })
      trace?.reply('first')
      await client.request({ op: 'kill', name })
      trace?.reply('repeat')
    }
    expect(await client.request({ op: 'census' })).toEqual([])
    await expect
      .poll(() => {
        const present = pids.filter((pid) => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        })
        trace?.pidPoll(present)
        return present
      })
      .toEqual([])
  } finally {
    trace?.assertionFinished()
  }
}, 30000)
it.skipIf(process.platform === 'win32')(
  'answers a replacement cursor query before the old program exits',
  async () => {
    await create('ignore-hup')
    const replacementLog = join(dir, 'replacement-input')
    writeFileSync(replacementLog, '')
    const respawned = client.request({
      op: 'respawn',
      name,
      launch: { ...launch('cursor-query'), args: [fixture, 'cursor-query', replacementLog] }
    })
    try {
      await expect.poll(() => readFileSync(inputLog, 'utf8')).toBe('hangup')
      await expect.poll(() => readFileSync(replacementLog, 'utf8'), { timeout: 2000 }).toBe('\x1b[2;3R')
      expect(await capture()).toContain('READY')
    } finally {
      await respawned
    }
  },
  12000
)

it.skipIf(process.platform === 'win32')(
  'answers census promptly during a kill waiting on hangup',
  async () => {
    await create('ignore-hup')
    const killed = client.request({ op: 'kill', name })
    try {
      await expect.poll(() => readFileSync(inputLog, 'utf8'), { timeout: 1000 }).toBe('hangup')
      const start = performance.now()
      const sessions = await client.request({ op: 'census' })
      expect(performance.now() - start).toBeLessThan(150)
      expect(sessions).toMatchObject([{ name, dead: false, stopping: true }])
    } finally {
      await killed
    }
    expect(await client.request({ op: 'census' })).toEqual([])
  },
  12000
)

it('exitWhenEmpty waits for the first session and drains the last reply', async () => {
  client.close()
  await server.close()
  server = await startServer({ socket, token, exitWhenEmpty: true })
  client = await SessionClient.connect(socket, token)
  expect(await client.request({ op: 'census' })).toEqual([])
  await create('plain')
  await client.request({ op: 'kill', name })
  await server.closed
})

it('rejects a bad first line once and echoes ids after a malformed request', async () => {
  for (const first of [
    '!',
    JSON.stringify({ id: 1, op: 'describe', name }),
    JSON.stringify({ op: 'hello', token, version: PROTOCOL_VERSION + 1 })
  ]) {
    const peer = createConnection({ path: socket })
    const lines = createInterface({ input: peer })
    peer.write(first + '\n{"id":1,"op":"census"}\n')
    const replies: unknown[] = []
    for await (const line of lines) replies.push(JSON.parse(line))
    expect(replies).toEqual([{ ok: false, error: expect.any(String) }])
  }
  const peer = createConnection({ path: socket })
  try {
    const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
    await authenticatePeer(peer, lines)
    peer.write('!\n{"id":4,"op":"bogus"}\n{"id":7,"op":"census"}\n')
    const replies: unknown[] = []
    for (let i = 0; i < 3; i++) replies.push(JSON.parse((await lines.next()).value))
    expect(replies).toEqual([
      { ok: false, error: expect.any(String) },
      { id: 4, ok: false, error: expect.any(String) },
      { id: 7, ok: true, result: [] }
    ])
  } finally {
    peer.destroy()
  }
})

it.skipIf(process.platform === 'win32')(
  'recovers an abandoned Unix socket, with exactly one winner among concurrent hosts',
  async () => {
    client.close()
    await server.close()
    const abandoned = createServer()
    abandoned.listen({ path: socket + 'a' })
    await once(abandoned, 'listening')
    renameSync(socket + 'a', socket)
    await new Promise<void>((r) => abandoned.close(() => r()))
    const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => startServer({ socket, token })))
    const winners = attempts.flatMap((a) => (a.status === 'fulfilled' ? [a.value] : []))
    try {
      expect(winners).toHaveLength(1)
      client = await SessionClient.connect(socket, token)
      expect(await client.request({ op: 'census' })).toEqual([])
    } finally {
      client.close()
      await Promise.all(winners.map((w) => w.close()))
    }
  }
)

it('times out an unanswered request and continues matching later replies by id', async () => {
  // A protocol peer withholds one request and answers the next two in reverse order.
  const address = socket + 't'
  const peer = createServer((connection) => {
    const handshake = new HostHandshake(token, {
      protocol: PROTOCOL_VERSION,
      hostPid: process.pid,
      startedAt: Date.now()
    })
    let previous: number | undefined
    createInterface({ input: connection }).on('line', (line) => {
      const { op, id } = JSON.parse(line)
      const reply = (id: number | undefined, result: unknown): boolean =>
        connection.write(JSON.stringify({ id, ok: true, result }) + '\n')
      if (!handshake.authenticated) {
        connection.write(JSON.stringify(handshake.accept(JSON.parse(line))) + '\n')
        return
      }
      if (op === 'key') connection.write(JSON.stringify({ ok: false, error: 'Frame rejected' }) + '\n')
      if (op === 'capture') {
        if (previous === undefined) previous = id
        else {
          reply(id, 'second')
          reply(previous, 'first')
        }
      }
    })
  })
  peer.listen({ path: address })
  await once(peer, 'listening')
  const requester = await SessionClient.connect(address, token, 200)
  try {
    await expect(requester.request({ op: 'census' })).rejects.toThrow(/timed out/i)
    await expect(requester.request({ op: 'key', name, key: '1' })).rejects.toThrow('Frame rejected')
    const cmd = { op: 'capture', name, history: 0 } as const
    expect(await Promise.all([requester.request(cmd), requester.request(cmd)])).toEqual(['first', 'second'])
  } finally {
    requester.close()
    await new Promise<void>((r) => peer.close(() => r()))
  }
})

it.skipIf(process.platform === 'win32')('refuses overlong Unix paths before the OS truncates them', async () => {
  const address = join(dir, 'p', 's'.repeat(140))
  let unexpected: Awaited<ReturnType<typeof startServer>> | undefined
  try {
    await expect(
      startServer({ socket: address, token }).then((host) => {
        unexpected = host
      })
    ).rejects.toThrow(/too long/i)
  } finally {
    await unexpected?.close()
  }
})

it.skipIf(process.platform === 'win32')('preserves an existing regular file at the requested socket path', async () => {
  const address = join(dir, 'p', 'occupied')
  writeFileSync(address, 'keep')
  await expect(startServer({ socket: address, token })).rejects.toThrow()
  expect(readFileSync(address, 'utf8')).toBe('keep')
})

it('can delete the working directory immediately after kill', async () => {
  const cwd = mkdtempSync(join(dir, 'work-'))
  const program = await client.request({ op: 'create', name, cols: 40, rows: 6, launch: { ...launch('plain'), cwd } })
  await expect.poll(() => capture()).toContain('READY')
  await client.request({ op: 'kill', name })
  rmSync(cwd, { recursive: true })
  expect(() => process.kill(program.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
})

it('a standalone host started with ELECTRON_RUN_AS_NODE launches a real pane without the flag', async () => {
  const { client: probe, state } = await findOrStartHost({
    userDataDir: dir,
    entryPath: await buildTestHost(join(dir, 'host.cjs')),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: join(process.cwd(), 'node_modules') }
  })
  standalonePids.add(state.pid)
  try {
    const pane = await probe.request({
      op: 'create',
      name,
      cols: 80,
      rows: 6,
      launch: { ...launch('quiet'), args: ['-p', 'process.env.ELECTRON_RUN_AS_NODE ?? "ABSENT"'] }
    })
    if (pane.pid) standalonePids.add(pane.pid)
    await expect
      .poll(() => probe.request({ op: 'census' }), { timeout: 5000 })
      .toMatchObject([{ dead: true, exitCode: 0 }])
    expect((await probe.request({ op: 'capture', name, history: 0 })).trim()).toBe('ABSENT')
  } finally {
    try {
      await probe.request({ op: 'shutdown' })
    } finally {
      probe.close()
      killTestHost(state.pid)
      await probe.closed
    }
  }
}, 15000)

it.skipIf(process.platform === 'win32')(
  'the standalone main keeps serving after SIGHUP',
  async () => {
    const entry = await buildTestHost(join(dir, 'host.cjs'))
    const tokenPath = join(dir, 'token'),
      log = join(dir, 'log'),
      address = socket + 'h'
    writeFileSync(tokenPath, token, { mode: 0o600 })
    const child = spawn(process.execPath, [entry, '--socket', address, '--token-file', tokenPath, '--log', log], {
      env: { ...process.env, NODE_PATH: join(process.cwd(), 'node_modules') },
      stdio: 'ignore'
    })
    const exited = once(child, 'exit')
    let probe: SessionClient | undefined
    try {
      await expect.poll(() => readFileSync(log, 'utf8'), { timeout: 5000 }).toContain('listening')
      probe = await SessionClient.connect(address, token)
      expect(child.kill('SIGHUP')).toBe(true)
      expect(await probe.request({ op: 'census' })).toEqual([])
      await probe.request({ op: 'shutdown' })
      expect(await exited).toEqual([0, null])
    } finally {
      probe?.close()
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      await exited
    }
  },
  12000
)

it.skipIf(process.platform === 'win32')(
  'allows the program to save on POSIX hangup',
  async () => {
    await create('save-on-hup')
    await client.request({ op: 'kill', name })
    expect(readFileSync(inputLog + '.saved', 'utf8')).toBe('saved')
  },
  10000
)

it('acknowledges authenticated shutdown after every child is gone and closes the listener', async () => {
  const first = await create('plain')
  const second = await client.request({ op: 'create', name: 'two', cols: 40, rows: 6, launch: launch('plain') })
  const unauthenticated = createConnection({ path: socket })
  const lines = createInterface({ input: unauthenticated })
  unauthenticated.write('{"id":1,"op":"shutdown"}\n')
  const replies: unknown[] = []
  for await (const line of lines) replies.push(JSON.parse(line))
  expect(replies).toEqual([{ ok: false, error: expect.any(String) }])
  expect(await client.request({ op: 'census' })).toHaveLength(2)
  expect(await client.request({ op: 'shutdown' })).toBeNull()
  for (const { pid } of [first, second])
    expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  await Promise.all([client.closed, server.closed])
  await expect(SessionClient.connect(socket, token)).rejects.toThrow()
})

it('can request shutdown from an attached viewer and receive its final reply', async () => {
  await create('plain')
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    await authenticatePeer(peer, lines)
    peer.write(JSON.stringify({ op: 'attach', id: 1, name }) + '\n')
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'snapshot' })
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ id: 1, ok: true })
    peer.write('{"id":2,"op":"shutdown"}\n')
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'exit' })
    expect(JSON.parse((await lines.next()).value)).toEqual({ id: 2, ok: true, result: null })
    expect((await lines.next()).done).toBe(true)
  } finally {
    peer.destroy()
  }
})

it.each([-1, -86400000])('authenticates a new host born at pre-epoch time %i', async (time) => {
  client.close()
  await server.close()
  const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(time)
  try {
    server = await startServer({ socket, token })
  } finally {
    clock.mockRestore()
  }
  client = await SessionClient.connect(socket, token)
  expect(client.hostInfo.startedAt).toBe(0)
})

it('exposes the same host identity to clients connecting at different times', async () => {
  const identity = client.hostInfo
  expect(identity).toEqual({
    protocol: PROTOCOL_VERSION,
    hostPid: process.pid,
    startedAt: expect.any(Number),
    envFromFile: true
  })
  expect(identity.startedAt).toBeGreaterThan(0)
  expect(identity.startedAt).toBeLessThanOrEqual(Date.now())
  await create('plain')
  const other = await SessionClient.connect(socket, token)
  try {
    expect(other.hostInfo).toEqual(identity)
  } finally {
    other.close()
  }
})

it('delivers a shutdown cleanup error to the requester and later listener observers', async () => {
  const address = socket + 'e'
  const other = await startServer({ socket: address, token })
  const requester = await SessionClient.connect(address, token)
  const failure = new Error('Program in session one did not exit within 5 seconds')
  const cleanup = vi.spyOn(SessionHost.prototype, 'dispose').mockRejectedValueOnce(failure)
  try {
    await expect(requester.request({ op: 'shutdown' })).rejects.toThrow(failure.message)
    await requester.closed
    // A library consumer can await closed after handling the reply.
    await new Promise<void>((resolve) => setImmediate(resolve))
    await expect(other.closed).rejects.toThrow(failure.message)
  } finally {
    cleanup.mockRestore()
    requester.close()
    await other.close().catch(() => {})
  }
})

it('two captures under the reply limit, sent together, both arrive and the connection survives', async () => {
  const file = join(dir, 'wide.bin')
  writeFileSync(file, ('x'.repeat(250) + '─'.repeat(150) + '\r\n').repeat(10100) + 'END WIDE')
  const feed = fileURLToPath(new URL('./fixtures/feed.mjs', import.meta.url))
  await client.request({ op: 'create', name, cols: 400, rows: 50, launch: { ...launch('plain'), args: [feed, file] } })
  await expect.poll(() => capture(), { timeout: 30000 }).toContain('END WIDE')
  const single = await capture(10000)
  expect(Buffer.byteLength(single)).toBeGreaterThan(4 * 1024 * 1024)
  expect(Buffer.byteLength(single)).toBeLessThan(8 * 1024 * 1024)
  const pair = await Promise.all([capture(10000), capture(10000)].map((result) => result.then((s) => s === single)))
  expect(pair).toEqual([true, true])
  await expect(client.request({ op: 'census' })).resolves.toHaveLength(1)
}, 60000)

it('rejects only the oversized capture on a shared control connection', async () => {
  const file = join(dir, 'wide.bin')
  writeFileSync(file, ('─'.repeat(400) + '\r\n').repeat(10100) + 'END WIDE')
  const feed = fileURLToPath(new URL('./fixtures/feed.mjs', import.meta.url))
  await client.request({ op: 'create', name, cols: 400, rows: 50, launch: { ...launch('plain'), args: [feed, file] } })
  await expect.poll(() => capture(), { timeout: 30000 }).toContain('END WIDE')
  const [big, sibling] = await Promise.allSettled([capture(10000), capture()])
  expect(big).toMatchObject({ status: 'rejected', reason: new Error('Result exceeds 8 MiB reply limit') })
  expect(sibling).toMatchObject({ status: 'fulfilled', value: expect.stringContaining('END WIDE') })
  expect(await client.request({ op: 'census' })).toHaveLength(1)
}, 45000)

it('attaches to 5,000 rows of color-dense terminal history', async () => {
  const cols = 200
  const file = join(dir, 'diff.bin')
  const lines = Array.from({ length: 6000 }, (_, i) => {
    let row = i % 2 ? '\x1b[48;2;34;64;34m' : '\x1b[48;2;64;34;34m'
    for (let c = 0; c < cols; c += 3) {
      row +=
        '\x1b[38;2;' +
        ((c * 37 + i) % 256) +
        ';' +
        ((c * 11) % 256) +
        ';' +
        ((i * 7) % 256) +
        'm' +
        'abc'.slice(0, Math.min(3, cols - c))
    }
    return row + '\x1b[0m\r\n'
  })
  writeFileSync(file, lines.join('') + 'END DIFF\r\n')
  const feed = fileURLToPath(new URL('./fixtures/feed.mjs', import.meta.url))
  await client.request({ op: 'create', name, cols, rows: 50, launch: { ...launch('plain'), args: [feed, file] } })
  await expect.poll(() => capture(), { timeout: 30000 }).toContain('END DIFF')
  let first: ViewerEvent | undefined
  const stream = await client.attach(name, (e) => {
    first ??= e
  })
  try {
    expect(first).toMatchObject({ event: 'snapshot', data: expect.stringContaining('END DIFF') })
  } finally {
    stream.close()
  }
}, 60000)

it('refuses missing programs and directories before changing a session', async () => {
  const original = await create('plain')
  for (const [bad, reason] of [
    [{ ...launch('plain'), file: join(dir, 'absent') }, 'Program not found: ' + join(dir, 'absent')],
    [{ ...launch('plain'), cwd: join(dir, 'absent') }, 'No such directory: ' + join(dir, 'absent')]
  ] as const) {
    await expect(client.request({ op: 'create', name: 'other', cols: 40, rows: 6, launch: bad })).rejects.toThrow(
      reason
    )
    await expect(client.request({ op: 'respawn', name, launch: bad })).rejects.toThrow(reason)
    expect(await client.request({ op: 'census' })).toEqual([original])
  }
})

it.skipIf(process.platform === 'win32')('hangup lets a job-control program end its background job', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/hupshell.mjs', import.meta.url))
  await client.request({ op: 'create', name, cols: 80, rows: 6, launch: { ...launch('plain'), args: [fixture] } })
  let pid = 0
  await expect.poll(async () => (pid = Number((await capture()).match(/JOB (\d+)/)?.[1] ?? 0))).toBeGreaterThan(0)
  try {
    await client.request({ op: 'kill', name })
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0)
            return true
          } catch {
            return false
          }
        },
        { timeout: 3000 }
      )
      .toBe(false)
  } catch (failure) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
    throw failure
  }
})

it('sends an explicit refusal before closing when authentication slots are occupied', async () => {
  const full = vi.spyOn(PendingHandshakes.prototype, 'admit').mockReturnValue(undefined)
  try {
    await expect(SessionClient.connect(socket, token)).rejects.toThrow('Too many pending handshakes')
    expect(await client.request({ op: 'census' })).toEqual([])
  } finally {
    full.mockRestore()
  }
})

it('sends one client-proof refusal and closes the handshake socket', async () => {
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    peer.write(JSON.stringify({ op: 'hello', version: PROTOCOL_VERSION, nonce: '1'.repeat(64) }) + '\n')
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ ok: true })
    peer.write(JSON.stringify({ op: 'authenticate', proof: '0'.repeat(64) }) + '\n')
    expect(JSON.parse((await lines.next()).value)).toEqual({ ok: false, error: 'Invalid client proof' })
    expect((await lines.next()).done).toBe(true)
  } finally {
    peer.destroy()
  }
})

it('keeps the authenticated control connection past the handshake deadline', async () => {
  await new Promise((resolve) => setTimeout(resolve, 5500))
  expect(await client.request({ op: 'census' })).toEqual([])
}, 10000)

it('authentication frees the last available slot while the authenticated client stays connected', async () => {
  const pool = new PendingHandshakes()
  const reserved = Array.from(
    { length: 63 },
    () => pool.admit(Object.assign(new EventEmitter(), { destroy: vi.fn() }))!
  )
  const admitReserved = pool.admit.bind(pool)
  const admit = vi.spyOn(PendingHandshakes.prototype, 'admit').mockImplementation(admitReserved)
  const connected: SessionClient[] = []
  try {
    connected.push(await SessionClient.connect(socket, token))
    connected.push(await SessionClient.connect(socket, token))
    for (const peer of connected) expect(await peer.request({ op: 'census' })).toEqual([])
  } finally {
    admit.mockRestore()
    for (const peer of connected) peer.close()
    for (const release of reserved) release()
  }
})

it('applies the client handshake deadline when the host stays silent', async () => {
  const path = socket + 'silent'
  const silent = createServer((peer) => peer.resume())
  silent.listen({ path })
  await once(silent, 'listening')
  try {
    const began = performance.now()
    await expect(SessionClient.connect(path, token, 9000)).rejects.toThrow('Session host authentication timed out')
    expect(performance.now() - began).toBeGreaterThanOrEqual(4900)
    expect(performance.now() - began).toBeLessThan(7000)
  } finally {
    await new Promise<void>((resolve) => silent.close(() => resolve()))
  }
}, 12000)

it('uses the small handshake line limit until proof succeeds', async () => {
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })
  peer.write(' '.repeat(4096) + '{}\n')
  const replies: unknown[] = []
  for await (const line of lines) replies.push(JSON.parse(line))
  expect(replies).toEqual([{ ok: false, error: 'Line too large' }])
  await create('plain')
  await client.input(name, 'x'.repeat(8000))
})

it.skipIf(process.platform === 'win32')('refuses a socket symlink before asking the system to listen', async () => {
  const address = join(dir, 'p', 'link')
  symlinkSync(join(dir, 'p', 'unused'), address)
  const listener = createServer()
  const attempt = vi.spyOn(listener, 'listen').mockImplementation(() => {
    throw new Error('unexpected listen')
  })
  await expect(listenLocal(listener, address)).rejects.toThrow(/non-socket|symlink/)
  expect(attempt).not.toHaveBeenCalled()
})

it.skipIf(process.platform !== 'win32')('round trips structured Windows arguments through a real process', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/argv.mjs', import.meta.url))
  const args = ['', 'tab\tinside', 'two words', '"quoted words"', 'a\\"b', 'tail with space\\']
  await client.request({
    op: 'create',
    name,
    cols: 40,
    rows: 6,
    launch: { ...launch('plain'), args: [fixture, ...args], env: { MC_ARGV_FILE: inputLog } }
  })
  await expect.poll(() => readFileSync(inputLog, 'utf8'), { timeout: 5000 }).toBe(JSON.stringify(args))
})

it('kills a program immediately after creation even if it never prints', async () => {
  const { pid } = await client.request({
    op: 'create',
    name,
    cols: 40,
    rows: 6,
    launch: { ...launch('quiet'), args: ['-e', 'setInterval(()=>{},60000)'] }
  })
  const started = performance.now()
  await client.request({ op: 'kill', name })
  expect(performance.now() - started).toBeLessThan(5000)
  expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  expect(await client.request({ op: 'census' })).toEqual([])
}, 12000)

it('associates a pipelined resize with the attaching viewer', async () => {
  await create('plain')
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    await authenticatePeer(peer, lines)
    peer.write(
      [
        { id: 1, op: 'attach', name, cols: 30, rows: 8 },
        { id: 2, op: 'resize', name, cols: 36, rows: 9 }
      ]
        .map((frame) => JSON.stringify(frame) + '\n')
        .join('')
    )
    expect(await readViewerReply(lines, 2)).toEqual({ id: 2, ok: true, result: null })
    expect(await client.request({ op: 'census' })).toMatchObject([{ cols: 36, rows: 9, viewers: 1 }])
  } finally {
    peer.destroy()
  }
})

it('refuses a resize for a different session on an attached viewer connection', async () => {
  await create('plain')
  const other = 'other'
  await client.request({ op: 'create', name: other, cols: 55, rows: 12, launch: launch('quiet') })
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    await authenticatePeer(peer, lines)
    peer.write(JSON.stringify({ id: 1, op: 'attach', name, cols: 30, rows: 8 }) + '\n')
    expect(JSON.parse((await lines.next()).value)).toMatchObject({ event: 'snapshot', cols: 30, rows: 8 })
    expect(await readViewerReply(lines, 1)).toEqual({ id: 1, ok: true, result: null })
    // Queue viewer output before the resize reply even on platforms that do not repaint on resize.
    await client.input(name, '!')
    await expect.poll(() => capture()).toContain('LIVE OUTPUT')
    peer.write(JSON.stringify({ id: 2, op: 'resize', name: other, cols: 36, rows: 9 }) + '\n')
    expect(await readViewerReply(lines, 2)).toEqual({
      id: 2,
      ok: false,
      error: 'Viewer is not attached to this session'
    })
    expect(await client.request({ op: 'census' })).toMatchObject([
      { name, cols: 30, rows: 8, viewers: 1 },
      { name: other, cols: 55, rows: 12, viewers: 0 }
    ])
  } finally {
    peer.destroy()
  }
})

it('serializes two valid attaches on one connection', async () => {
  await create('plain')
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    await authenticatePeer(peer, lines)
    peer.write([1, 2].map((id) => JSON.stringify({ id, op: 'attach', name }) + '\n').join(''))
    const messages: unknown[] = []
    for (let i = 0; i < 3; i++) messages.push(JSON.parse((await lines.next()).value))
    expect(messages).toMatchObject([
      { event: 'snapshot' },
      { id: 1, ok: true },
      { id: 2, ok: false, error: 'Connection already has a viewer' }
    ])
    expect(await client.request({ op: 'census' })).toMatchObject([{ viewers: 1 }])
  } finally {
    peer.destroy()
  }
})

it('accepts a valid attach pipelined after a missing session', async () => {
  await create('plain')
  const peer = createConnection({ path: socket })
  const lines = createInterface({ input: peer })[Symbol.asyncIterator]()
  try {
    await authenticatePeer(peer, lines)
    peer.write('{"id":1,"op":"attach","name":"absent"}\n' + JSON.stringify({ op: 'attach', id: 2, name }) + '\n')
    const replies: unknown[] = []
    for (let i = 0; i < 3; i++) {
      const msg = JSON.parse((await lines.next()).value)
      replies.push(msg)
      if (msg.id === 2) break
    }
    expect(replies).toMatchObject([
      { id: 1, ok: false, error: 'Unknown session' },
      { event: 'snapshot' },
      { id: 2, ok: true }
    ])
  } finally {
    peer.destroy()
  }
})

it('exitWhenEmpty rechecks the census when a replacement create is already queued', async () => {
  client.close()
  await server.close()
  server = await startServer({ socket, token, exitWhenEmpty: true })
  client = await SessionClient.connect(socket, token)
  await create('plain')
  await Promise.all([client.request({ op: 'kill', name }), create('plain')])
  expect(await client.request({ op: 'census' })).toMatchObject([{ name, dead: false }])
})
it.skipIf(process.platform === 'win32')(
  'refuses an existing public directory and a symlinked private directory',
  async () => {
    const pub = join(dir, 'public'),
      link = join(dir, 'linked')
    mkdirSync(pub)
    chmodSync(pub, 0o755)
    symlinkSync(join(dir, 'p'), link)
    for (const parent of [pub, link]) {
      const attempt = startServer({ socket: join(parent, 't'), token }).then((host) => host.close())
      await expect(attempt).rejects.toThrow(/private/)
    }
  }
)

it('passes the host scrollback option through to captured history', async () => {
  client.close()
  await server.close()
  server = await startServer({ socket, token, scrollback: 7 })
  client = await SessionClient.connect(socket, token)
  await create('history')
  const rows = (await capture(500)).split('\n')
  expect(rows).toHaveLength(7 + 6 + 1)
  expect(rows.join('\n')).toContain('history-299')
})

it.skipIf(process.platform !== 'win32')('starts the Node prompt with no arguments on Windows', async () => {
  await client.request({ op: 'create', name, cols: 80, rows: 24, launch: { ...launch('plain'), args: [] } })
  await expect.poll(() => capture(), { timeout: 5000 }).toContain('Welcome to Node.js')
  expect(await client.request({ op: 'census' })).toMatchObject([{ dead: false }])
  expect(await capture()).not.toContain('Cannot find module')
})

async function windowsConsoleHostPids(signal = AbortSignal.timeout(5000)): Promise<string[]> {
  const query = `Get-CimInstance Win32_Process -ErrorAction Stop -Filter "Name='conhost.exe' AND ParentProcessId=${process.pid}" | Select-Object -ExpandProperty ProcessId`
  const { stdout } = await promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', query], {
    windowsHide: true,
    signal
  })
  return stdout.trim().split(/\s+/).filter(Boolean)
}

it.skipIf(process.platform !== 'win32').each(['release', 'shutdown', 'respawn then kill'] as const)(
  'releases new Windows console hosts after natural exit and %s',
  async (action) => {
    const baseline = new Set(await windowsConsoleHostPids())
    const newHosts = async (signal?: AbortSignal): Promise<string[]> =>
      (await windowsConsoleHostPids(signal)).filter((pid) => !baseline.has(pid))
    await create('plain')
    let remaining = await newHosts()
    expect(remaining.length).toBeGreaterThan(0)
    await client.input(name, '#')
    await expect
      .poll(() => client.request({ op: 'census' }), { timeout: 5000 })
      .toMatchObject([{ dead: true, exitCode: 7 }])
    if (action === 'shutdown') {
      await client.request({ op: 'shutdown' })
      await server.closed
    } else {
      if (action === 'release') await client.request({ op: 'release', name })
      else {
        const next = await client.request({ op: 'respawn', name, launch: launch('plain') })
        expect(next.dead).toBe(false)
        await client.request({ op: 'kill', name })
      }
      expect(await client.request({ op: 'census' })).toEqual([])
    }

    // Bound in-flight PowerShell queries too. On timeout, report the last observed PIDs.
    const deadline = AbortSignal.timeout(5000)
    await expect
      .poll(
        async () => {
          if (!deadline.aborted) remaining = await newHosts(deadline)
          return remaining
        },
        { timeout: 5000, interval: 100 }
      )
      .toEqual([])
  },
  30000
)
