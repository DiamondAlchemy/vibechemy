import { Terminal } from '@xterm/headless'
import { expect, it, vi } from 'vitest'
import { checkExecutable } from './launch'
import { SessionHost, type Viewer } from './core'
import { terminalEnv, type Program } from './terminal'
import type { Launch, SessionDescription, ViewerEvent } from '../../shared/sessionhost/protocol'

const launch: Launch = { file: 'node', args: [], cwd: '.', env: {}, unsetEnv: [] }
const create = { op: 'create', name: 'one', launch, cols: 5, rows: 3 } as const
class FakeProgram implements Program {
  pid = 321
  write = vi.fn()
  writeQueryReply = this.write
  resize = vi.fn()
  hasExited = vi.fn(() => false)
  dispose = vi.fn((exited: boolean) => {
    if (!exited) this.exit({ exitCode: 0 })
  })
  fault: (error: Error) => void = () => {}
  onError(cb: typeof this.fault): void {
    this.fault = cb
  }
  output: (data: string) => void = () => {}
  exit: (event: { exitCode: number; signal?: number }) => void = () => {}
  onData(cb: typeof this.output): void {
    this.output = cb
  }
  onExit(cb: typeof this.exit): void {
    this.exit = cb
  }
}
function setup(platform = process.platform): { host: SessionHost; programs: FakeProgram[] } {
  const programs: FakeProgram[] = []
  const host = new SessionHost({
    platform,
    spawn: () => {
      const p = new FakeProgram()
      programs.push(p)
      return p
    },
    now: () => 123,
    snapshotHistory: 1
  })
  return { host, programs }
}
function viewer(): { events: ViewerEvent[]; sink: Viewer } {
  const events: ViewerEvent[] = []
  const sink: Viewer = {
    send: (event) => {
      events.push(event)
      return true
    },
    close: vi.fn()
  }
  return { events, sink }
}

it.each(['darwin', 'win32'] as const)(
  'routes terminal query replies on %s only to a live current generation',
  async (platform) => {
    const { host, programs } = setup(platform)
    const flush = (): Promise<unknown> => host.run({ op: 'capture', name: 'one', history: 0 })
    try {
      await host.run(create)
      const old = programs[0]
      old.output('\x1b[2;3H\x1b[6n')
      await flush()
      const expected = platform === 'win32' ? [] : [['\x1b[2;3R']]
      expect(old.write.mock.calls).toEqual(expected)

      await host.run({ op: 'respawn', name: 'one', launch })
      old.output('\x1b[6n')
      const next = programs[1]
      next.output('\x1b[2;3H\x1b[6n')
      await flush()
      expect(old.write.mock.calls).toEqual(expected)
      expect(next.write.mock.calls).toEqual(expected)

      next.output('\x1b[6n')
      next.exit({ exitCode: 0 })
      await flush()
      expect(next.write.mock.calls).toEqual(expected)
    } finally {
      await host.dispose()
    }
  }
)

it('recomputes the per-axis minimum when a sized viewer drops during output', async () => {
  const { host, programs } = setup()
  try {
    await host.run({ ...create, cols: 40, rows: 6 })
    const wide = viewer()
    await host.attach('one', wide.sink, { cols: 40, rows: 6 })
    await host.attach('one', { send: (event) => event.event !== 'data', close: vi.fn() }, { cols: 30, rows: 8 })
    expect(programs[0].resize.mock.calls).toEqual([[30, 6]])
    programs[0].output('drop')
    await expect.poll(() => host.run({ op: 'census' })).toMatchObject([{ viewers: 1, cols: 40, rows: 6 }])
    expect(programs[0].resize.mock.calls).toEqual([
      [30, 6],
      [40, 6]
    ])
    expect(wide.events.at(-1)).toEqual({ event: 'resize', cols: 40, rows: 6 })
  } finally {
    await host.dispose()
  }
})

it('retains the last viewer size when two viewers detach back to back', async () => {
  const { host, programs } = setup()
  try {
    await host.run({ ...create, cols: 40, rows: 6 })
    const wide = await host.attach('one', viewer().sink, { cols: 40, rows: 6 })
    const narrow = await host.attach('one', viewer().sink, { cols: 30, rows: 8 })
    narrow()
    wide()
    await expect.poll(() => host.run({ op: 'census' })).toMatchObject([{ viewers: 0, cols: 40, rows: 6 }])
    expect(programs[0].resize.mock.calls).toEqual([
      [30, 6],
      [40, 6]
    ])
  } finally {
    await host.dispose()
  }
})

it('restores viewer sizing after a failed attach or resize', async () => {
  const { host, programs } = setup()
  try {
    await host.run({ ...create, cols: 40, rows: 6 })
    const original = viewer().sink
    await host.attach('one', original, { cols: 40, rows: 6 })
    const dropped = { send: () => false, close: vi.fn() }
    await expect(host.attach('one', dropped, { cols: 20, rows: 3 })).rejects.toThrow(/dropped/)
    expect(await host.run({ op: 'census' })).toMatchObject([{ cols: 40, rows: 6, viewers: 1 }])
    programs[0].resize.mockImplementationOnce(() => {
      throw new Error('Resize failed')
    })
    await expect(host.run({ op: 'resize', name: 'one', cols: 20, rows: 3 }, original)).rejects.toThrow('Resize failed')
    await host.attach('one', viewer().sink, { cols: 80, rows: 24 })
    expect(await host.run({ op: 'census' })).toMatchObject([{ cols: 40, rows: 6, viewers: 2 }])
  } finally {
    await host.dispose()
  }
})

it('captures wrapped rows, explicit spaces and blank rows after parser flush', async () => {
  const { host, programs } = setup()
  await host.run(create)
  programs[0].output('abcdef  \r\n\r\nx\r\n')
  expect(await host.run({ op: 'capture', name: 'one', history: 50 })).toBe('abcde\nf\n\nx\n\n')
  expect(await host.run({ op: 'capture', name: 'one', history: 0 })).toBe('\nx\n\n')
  const { sink, events } = viewer()
  await host.attach('one', sink)
  expect(events[0]).toMatchObject({ event: 'snapshot', data: expect.not.stringContaining('abcde') })
  await host.dispose()
})

it('keeps viewers, scrollback and serial across a generation change, ignores late callbacks', async () => {
  const { host, programs } = setup()
  const info = await host.run(create)
  expect(info).toMatchObject({ serial: 1, createdAt: 123, pid: 321, dead: false, viewers: 0 })
  const { events, sink } = viewer()
  await host.attach('one', sink)
  programs[0].output('hist\r\nb\r\nc\r\nd\x1b[?1049hALT\x1b[?2004;1;1003h')
  await host.run({ op: 'paste', name: 'one', text: 'a\n' })
  expect(programs[0].write).toHaveBeenCalledWith('\x1b[200~a\r\x1b[201~')
  expect(await host.run({ op: 'respawn', name: 'one', launch })).toMatchObject({ serial: 1, viewers: 1 })
  programs[0].output('stale')
  programs[0].exit({ exitCode: 7 })
  expect(await host.run({ op: 'capture', name: 'one', history: 5 })).toBe('hist\n\n\n\n')
  const detach = await host.attach('one', viewer().sink)
  detach()
  programs[1].output('N')
  expect(await host.run({ op: 'capture', name: 'one', history: 0 })).toBe('N\n\n\n')
  await host.run({ op: 'paste', name: 'one', text: 'b\n' })
  await host.run({ op: 'key', name: 'one', key: 'Up' })
  expect(programs[1].write.mock.calls).toEqual([['b\r'], ['\x1b[A']])
  expect(events.map((e) => e.event)).toEqual(['snapshot', 'data', 'respawn', 'data'])
  await host.dispose()
  await host.dispose()
  expect(programs.map((p) => p.dispose.mock.calls.length)).toEqual([1, 1])
})

it('retains exits, refuses all dead input, and releases before or after exit', async () => {
  const { host, programs } = setup()
  await host.run(create)
  programs[0].output('last')
  programs[0].exit({ exitCode: 7, signal: 3 })
  programs[0].exit({ exitCode: 8 })
  expect(await host.run({ op: 'census' })).toMatchObject([{ dead: true, exitCode: 7, signal: 3 }])
  const { events, sink } = viewer()
  await host.attach('one', sink)
  expect(events).toMatchObject([
    { event: 'snapshot', data: 'last' },
    { event: 'exit', exitCode: 7 }
  ])
  for (const cmd of [
    { op: 'input', base64: 'eA==' },
    { op: 'paste', text: 'x' },
    { op: 'key', key: 'Enter' }
  ] as const) {
    await expect(host.run({ name: 'one', ...cmd })).rejects.toThrow('dead')
  }
  await host.run({ op: 'release', name: 'one' })
  await host.run({ op: 'release', name: 'one' })
  expect(await host.run({ op: 'census' })).toEqual([])
  expect(programs[0].dispose).toHaveBeenCalledTimes(1)
  await host.run(create)
  await host.run({ op: 'release', name: 'one' })
  programs[1].exit({ exitCode: 0 })
  await expect.poll(() => host.run({ op: 'census' })).toEqual([])
})

it('serializes concurrent requests and snapshots without losing or duplicating output', async () => {
  const { host, programs } = setup()
  const creation = host.run(create)
  const duplicate = host.run(create)
  await expect(duplicate).rejects.toThrow(/exists/)
  await creation
  const { sink, events } = viewer()
  programs[0].output('first')
  const attach = host.attach('one', sink)
  programs[0].output('!')
  await attach
  const commands = ['1', '2', '3'].map((data) =>
    host.run({ op: 'input', name: 'one', base64: Buffer.from(data).toString('base64') })
  )
  await Promise.all(commands)
  expect(programs[0].write.mock.calls.flat().map(String)).toEqual(['1', '2', '3'])
  expect(events).toMatchObject([
    { event: 'snapshot', data: 'first' },
    { event: 'data', data: '!' }
  ])
  await host.dispose()
})

it('waits for a delayed pid for at most three seconds using the injected clock', async () => {
  const p = new FakeProgram()
  let now = 10
  p.pid = 0
  const host = new SessionHost({
    spawn: () => p,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    }
  })
  expect(await host.run(create)).toMatchObject({ pid: null })
  expect(now).toBe(3010)
  p.pid = 42
  expect(await host.run({ op: 'census' })).toMatchObject([{ pid: 42 }])
  await host.dispose()
})
it('uses platform environment name semantics and refuses disguised Windows batch entry points', () => {
  const l = { ...launch, env: { Path: 'new', TERM: 'other' }, unsetEnv: ['x'] }
  expect(terminalEnv(l, { PATH: 'old', X: 'remove', keep: 'ok' }, 'win32')).toEqual({
    Path: 'new',
    TERM: 'xterm-256color',
    keep: 'ok'
  })
  expect(terminalEnv(l, { X: 'keep' }, 'darwin')).toEqual({ Path: 'new', TERM: 'xterm-256color', X: 'keep' })
  // An exactly named launcher starts through cmd.exe; a stream, a trailing dot or space, or a
  // trailing separator is refused.
  for (const file of ['a.CmD', 'c:\\x y\\b.BAT']) expect(() => checkExecutable(file, 'win32')).not.toThrow()
  for (const file of ['a.CmD.', 'c:\\x y\\b.BAT ', 'a.cmd:s', 'c:\\x\\b.cmd\\', 'c:\\x\\b.cmd.\\'])
    expect(() => checkExecutable(file, 'win32')).toThrow(/batch/i)
  expect(() => checkExecutable('a.cmd.', 'darwin')).not.toThrow()
})

it.each(['darwin', 'linux', 'win32'] as const)('only forwards ELECTRON_RUN_AS_NODE on an explicit %s launch', (os) => {
  const inherited = { [os === 'win32' ? 'Electron_Run_As_Node' : 'ELECTRON_RUN_AS_NODE']: '1' }
  expect(terminalEnv(launch, inherited, os)).toEqual({ TERM: 'xterm-256color' })
  expect(terminalEnv({ ...launch, env: { ELECTRON_RUN_AS_NODE: 'explicit' } }, inherited, os)).toEqual({
    TERM: 'xterm-256color',
    ELECTRON_RUN_AS_NODE: 'explicit'
  })
})

it('describe preserves the submitted launch until a respawn succeeds', async () => {
  const spawn = vi.fn(() => new FakeProgram())
  const host = new SessionHost({ spawn })
  const describe = { op: 'describe', name: create.name } as const
  const original = { file: './tool', args: ['a b', '', '"q"'], cwd: './dir', env: { Mixed: 'x' }, unsetEnv: ['Z', 'A'] }
  try {
    const submitted = structuredClone(original)
    const creating = host.run({ ...create, launch: submitted })
    submitted.args.push('later edit')
    await creating
    const first = (await host.run(describe)) as SessionDescription
    expect(first.launch).toEqual(original)
    first.launch.env.Mixed = 'later edit'
    first.launch.unsetEnv.pop()

    spawn.mockImplementationOnce(() => {
      throw new Error('spawn failed')
    })
    await expect(host.run({ op: 'respawn', name: create.name, launch })).rejects.toThrow('spawn failed')
    expect(await host.run(describe)).toMatchObject({ launch: original })

    const replacement = new FakeProgram()
    spawn.mockReturnValueOnce(replacement)
    await host.run({ op: 'respawn', name: create.name, launch })
    replacement.exit({ exitCode: 7 })
    expect(await host.run(describe)).toMatchObject({ dead: true, exitCode: 7, launch })
  } finally {
    await host.dispose()
  }
})

it('rearms retention on respawn and keeps the old program on launch failure', async () => {
  const p = new FakeProgram()
  const spawn = vi
    .fn()
    .mockReturnValueOnce(p)
    .mockImplementationOnce(() => {
      throw new Error('spawn failed')
    })
  const replacement = new FakeProgram()
  spawn.mockReturnValueOnce(replacement)
  const host = new SessionHost({ spawn })
  await host.run(create)
  await expect(host.run({ op: 'respawn', name: 'one', launch })).rejects.toThrow('spawn failed')
  await host.run({ op: 'input', name: 'one', base64: Buffer.from('old').toString('base64') })
  expect(p.write).toHaveBeenCalledWith(Buffer.from('old'))
  await host.run({ op: 'release', name: 'one' })
  await host.run({ op: 'respawn', name: 'one', launch })
  replacement.output('final')
  replacement.exit({ exitCode: 7 })
  expect(await host.run({ op: 'census' })).toMatchObject([{ dead: true, exitCode: 7 }])
  expect(await host.run({ op: 'capture', name: 'one', history: 0 })).toBe('final\n\n\n')
  await host.run({ op: 'release', name: 'one' })
  expect(await host.run({ op: 'census' })).toEqual([])
})

it('rechecks empty after a queued replacement create succeeds or fails', async () => {
  const onEmpty = vi.fn()
  const spawn = vi.fn(() => new FakeProgram())
  const host = new SessionHost({ spawn, onEmpty })
  try {
    expect(host.emptyAfterUse).toBe(false)
    await host.run(create)
    await Promise.all([host.run({ op: 'kill', name: 'one' }), host.run(create)])
    expect(onEmpty).not.toHaveBeenCalled()
    spawn.mockImplementationOnce(() => {
      throw new Error('Cannot spawn')
    })
    const [kill, failed] = await Promise.allSettled([host.run({ op: 'kill', name: 'one' }), host.run(create)])
    expect(kill.status).toBe('fulfilled')
    expect(failed).toMatchObject({ status: 'rejected', reason: new Error('Cannot spawn') })
    expect(onEmpty).toHaveBeenCalledOnce()
    expect(host.emptyAfterUse).toBe(true)
  } finally {
    await host.dispose()
  }
})

it('reports a positive pid once available and hides native negative placeholders', async () => {
  const p = new FakeProgram()
  p.pid = -1
  let now = 0
  const host = new SessionHost({
    spawn: () => p,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    }
  })
  expect(await host.run(create)).toMatchObject({ pid: null })
  const next = new FakeProgram()
  let waited = 0
  next.pid = -1
  const second = new SessionHost({
    spawn: () => next,
    sleep: async (ms) => {
      waited += ms
      next.pid = 987
    }
  })
  expect(await second.run(create)).toMatchObject({ pid: 987 })
  expect(waited).toBe(50)
  await host.dispose()
  await second.dispose()
})

it('writes arbitrary viewer bytes directly to the PTY', async () => {
  const { host, programs } = setup()
  await host.run(create)
  const bytes = Buffer.from([0, 0x1b, 0x80, 0xff, 13, 10])
  await host.run({ op: 'input', name: 'one', base64: bytes.toString('base64') })
  expect(programs[0].write).toHaveBeenCalledWith(bytes)
  await host.dispose()
})

it.each(['kill', 'respawn', 'shutdown'] as const)('waits for physical exit before completing %s', async (operation) => {
  const old = new FakeProgram()
  old.dispose.mockImplementation(() => {})
  let now = 0
  const host = new SessionHost({
    spawn: vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(new FakeProgram()),
    now: () => now,
    sleep: async (ms) => {
      now += ms
      if (operation === 'kill')
        expect(await host.run({ op: 'census' })).toMatchObject([{ dead: false, stopping: true }])
      if (operation === 'respawn') expect(await host.run({ op: 'census' })).not.toMatchObject([{ stopping: true }])
      if (now >= 75) old.exit({ exitCode: 7 })
    }
  })
  await host.run(create)
  if (operation === 'shutdown') await host.dispose()
  else if (operation === 'respawn') await host.run({ op: 'respawn', name: 'one', launch })
  else await host.run({ op: 'kill', name: 'one' })
  expect(now).toBeGreaterThanOrEqual(75)
  expect(old.dispose).toHaveBeenCalledTimes(1)
  await host.dispose()
})

it('waits through a missing pid and accepts process disappearance without an exit event', async () => {
  const p = new FakeProgram()
  p.dispose.mockImplementation(() => {
    p.pid = 0
  })
  let now = 0
  p.hasExited.mockImplementation(() => p.pid > 0 && now >= 75)
  const host = new SessionHost({
    spawn: () => p,
    now: () => now,
    sleep: async (ms) => {
      now += ms
      if (now >= 50) p.pid = 321
    }
  })
  await host.run(create)
  await host.run({ op: 'kill', name: 'one' })
  expect(now).toBeGreaterThanOrEqual(75)
  expect(await host.run({ op: 'census' })).toEqual([])
})

it('removes the session and reports the five-second Windows kill timeout', async () => {
  const stuck = new FakeProgram()
  stuck.dispose.mockImplementation(() => {})
  let now = 0
  const host = new SessionHost({
    spawn: () => stuck,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    }
  })
  await host.run(create)
  await expect(host.run({ op: 'kill', name: 'one' })).rejects.toThrow(/exit.*5 seconds/i)
  expect(now).toBe(5000)
  expect(await host.run({ op: 'census' })).toEqual([])
})

it('delivers replacement output and query replies while the previous program is stopping', async () => {
  const old = new FakeProgram()
  const next = new FakeProgram()
  old.dispose.mockImplementation(() => {})
  let wake!: () => void
  const waiting = new Promise<void>((resolve) => {
    wake = resolve
  })
  const host = new SessionHost({
    platform: 'darwin',
    spawn: vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next),
    sleep: () => waiting
  })
  await host.run(create)
  const { events, sink } = viewer()
  await host.attach('one', sink)
  const respawned = host.run({ op: 'respawn', name: 'one', launch })
  try {
    await vi.waitFor(() => expect(old.dispose).toHaveBeenCalledOnce())
    old.output('late\x1b[6n')
    next.output('new\x1b[6n')
    await vi.waitFor(() => expect(next.write).toHaveBeenCalledWith('\x1b[1;4R'))
    expect(old.write).not.toHaveBeenCalled()
    expect(events.map((e) => e.event)).toEqual(['snapshot', 'respawn', 'data'])
    expect(await host.run({ op: 'capture', name: 'one', history: 0 })).toBe('new\n\n\n')

    let closed = false
    void host.dispose().then(() => {
      closed = true
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(closed).toBe(false)
  } finally {
    old.exit({ exitCode: 0 })
    wake()
    await respawned
    await host.dispose()
  }
})

it('keeps the replacement, viewers and history when the old program lingers', async () => {
  const old = new FakeProgram(),
    next = new FakeProgram()
  old.dispose.mockImplementation(() => {})
  next.pid = 789
  let now = 0
  const host = new SessionHost({
    spawn: vi.fn().mockReturnValueOnce(old).mockReturnValueOnce(next),
    now: () => now,
    sleep: async (ms) => {
      now += ms
    }
  })
  try {
    await host.run(create)
    const { events, sink } = viewer()
    await host.attach('one', sink)
    old.output('hist\r\nb\r\nc\r\nd')
    expect(await host.run({ op: 'respawn', name: 'one', launch })).toMatchObject({
      serial: 1,
      viewers: 1,
      pid: next.pid,
      dead: false,
      lingeringPid: old.pid
    })
    expect(now).toBe(5000)
    old.exit({ exitCode: 7 })
    next.output('new')
    expect(await host.run({ op: 'capture', name: 'one', history: 10 })).toBe('hist\nnew\n\n\n')
    await host.run({ op: 'key', name: 'one', key: 'Enter' })
    expect(next.write).toHaveBeenCalledWith('\r')
    expect(events.map((event) => event.event)).toEqual(['snapshot', 'data', 'respawn', 'data'])
    expect(await host.run({ op: 'census' })).toMatchObject([{ pid: next.pid, dead: false }])
  } finally {
    await host.dispose()
  }
})

it.each(['stubborn', 'exited', 'reaped'] as const)(
  'escalates only a surviving POSIX program after five seconds: %s',
  async (state) => {
    const p = new FakeProgram()
    p.dispose.mockImplementation(() => {})
    let now = 0
    const forceKill = vi.fn(() => {
      expect(now).toBe(5000)
      p.exit({ exitCode: 0, signal: 9 })
    })
    p.hasExited.mockImplementation(() => state === 'reaped' && now >= 5000)
    const host = new SessionHost({
      spawn: () => Object.assign(p, { forceKill }),
      now: () => now,
      sleep: async (ms) => {
        now += ms
        if (state === 'exited' && now === 5000) p.exit({ exitCode: 0 })
      }
    })
    await host.run(create)
    await host.run({ op: 'kill', name: 'one' })
    expect(forceKill).toHaveBeenCalledTimes(state === 'stubborn' ? 1 : 0)
    expect(p.dispose).toHaveBeenCalledTimes(1)
  }
)

it('reports a POSIX program still alive after seven seconds', async () => {
  const p = Object.assign(new FakeProgram(), { forceKill: vi.fn() })
  p.dispose.mockImplementation(() => {})
  let now = 0
  const host = new SessionHost({
    spawn: () => p,
    now: () => now,
    sleep: async (ms) => {
      now += ms
    }
  })
  await host.run(create)
  await expect(host.run({ op: 'kill', name: 'one' })).rejects.toThrow(/within 7 seconds/)
  expect(p.forceKill).toHaveBeenCalledOnce()
  expect(now).toBe(7000)
})

it('rejects a dropped attach explicitly and leaves no viewer', async () => {
  const { host } = setup()
  await host.run(create)
  await expect(host.attach('one', { send: () => false, close: vi.fn() })).rejects.toThrow(/viewer dropped/i)
  expect(await host.run({ op: 'census' })).toMatchObject([{ viewers: 0 }])
  await host.dispose()
})

it('writes nothing for an empty paste in either mode', async () => {
  const { host, programs } = setup()
  await host.run(create)
  for (const mode of ['h', 'l']) {
    programs[0].output('\x1b[?2004' + mode)
    await host.run({ op: 'paste', name: 'one', text: '' })
  }
  expect(programs[0].write).not.toHaveBeenCalled()
  await host.dispose()
})

it('retains a failed terminal and keeps other sessions usable on a PTY transport error', async () => {
  const { host, programs } = setup()
  await host.run(create)
  await host.run({ ...create, name: 'healthy' })
  programs[0].fault(new Error('PTY transport failed'))
  await expect.poll(() => host.run({ op: 'census' })).toMatchObject([{ dead: true, exitCode: -1 }, { dead: false }])
  expect(programs[0].dispose).toHaveBeenCalledTimes(1)
  await host.dispose()
})

it('returns an exit already observed while create was waiting for the pid', async () => {
  const p = new FakeProgram()
  p.pid = 0
  const host = new SessionHost({ spawn: () => p, sleep: async () => p.exit({ exitCode: 7 }) })
  expect(await host.run(create)).toMatchObject({ dead: true, exitCode: 7 })
  await host.dispose()
})

it('disposes the headless terminal exactly once when a session is removed', async () => {
  const { host } = setup()
  const disposed = vi.spyOn(Terminal.prototype, 'dispose')
  try {
    await host.run(create)
    await host.run({ op: 'kill', name: 'one' })
    await host.dispose()
    expect(disposed).toHaveBeenCalledTimes(1)
  } finally {
    disposed.mockRestore()
    await host.dispose()
  }
})

it('revives a retained dead session and accepts replacement output and input', async () => {
  const { host, programs } = setup()
  await host.run(create)
  programs[0].exit({ exitCode: 7 })
  expect(await host.run({ op: 'census' })).toMatchObject([{ dead: true }])
  expect(await host.run({ op: 'respawn', name: 'one', launch })).toMatchObject({ dead: false, exitCode: null })
  programs[1].output('back')
  expect(await host.run({ op: 'capture', name: 'one', history: 0 })).toContain('back')
  await host.run({ op: 'key', name: 'one', key: 'Enter' })
  expect(programs[1].write).toHaveBeenCalledWith('\r')
  await host.dispose()
})

it('keeps raw input behind earlier paste and key operations on the same session', async () => {
  const { host, programs } = setup()
  await host.run(create)
  programs[0].output('\x1b[?2004h')
  await Promise.all([
    host.run({ op: 'paste', name: 'one', text: 'paste' }),
    host.run({ op: 'input', name: 'one', base64: 'eA==' }),
    host.run({ op: 'key', name: 'one', key: 'Enter' }),
    host.run({ op: 'input', name: 'one', base64: 'eQ==' })
  ])
  expect(programs[0].write.mock.calls.flat().map(String)).toEqual(['\x1b[200~paste\x1b[201~', 'x', '\r', 'y'])
  await host.dispose()
})
