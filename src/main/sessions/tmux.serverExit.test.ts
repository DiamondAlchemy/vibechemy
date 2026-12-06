import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { promisify } from 'node:util'
import {
  hasSession,
  isPaneLive,
  killSession,
  listInputPanes,
  listLiveSessions,
  listSessions,
  newDetachedSession,
  paneIdentity,
  tmuxSocket
} from './tmux'

// When the last session ends, the tmux server exits. A query that reaches it meanwhile is queued on
// the socket and never answered: the client prints "server exited unexpectedly" (exit 1). That says
// nothing about the session, so the read probes must ask again and answer from what they then learn.
//
// The window is held open without load: a stopped server accepts no client, so the probe's
// connection waits in the socket's queue for as long as the test needs. Once the probe's own tmux
// client is connected, the server is killed without answering it, as an exiting server does, and
// the socket file stays behind, as it does after a real exit.

const pexec = promisify(execFile)
const NAME = `mc_exit_${process.pid}`
const LSOF = process.platform === 'darwin' ? '/usr/sbin/lsof' : 'lsof'
let server = 0

afterEach(() => {
  vi.useRealTimers()
  // Never leave a stopped or held server behind, whatever the test did.
  if (server === 0) return
  try {
    process.kill(server, 'SIGKILL')
  } catch {
    // Already gone.
  }
  server = 0
})

/**
 * True when `lsof -Fn` output shows a connected Unix socket on descriptor 3 or above. Node gives
 * every child connected socketpairs for its stdio (0 to 2): they say nothing about the server.
 */
function serverSocket(lsof: string): boolean {
  let fd = -1
  for (const line of lsof.split('\n')) {
    if (line.startsWith('f')) fd = /^f\d+$/.test(line) ? Number(line.slice(1)) : -1
    else if (line.startsWith('n->') && fd >= 3) return true
  }
  return false
}

/** Resolves once a tmux client running `subcommand` on this file's socket is connected to the server. */
async function connected(subcommand: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    const { stdout: pids } = await pexec('pgrep', ['-f', `tmux -L ${tmuxSocket()} ${subcommand}`]).catch(() => ({
      stdout: ''
    }))
    for (const pid of pids.split('\n').filter(Boolean)) {
      const { stdout: sockets } = await pexec(LSOF, ['-a', '-p', pid, '-U', '-Fn']).catch(() => ({ stdout: '' }))
      if (serverSocket(sockets)) return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`No ${subcommand} client connected within 5000 ms`)
}

const probes: [string, string, () => Promise<unknown>, unknown][] = [
  ['hasSession', 'has-session', () => hasSession(NAME), false],
  ['isPaneLive', 'display-message', () => isPaneLive(NAME), false],
  ['paneIdentity', 'display-message', () => paneIdentity(NAME), null],
  ['listSessions', 'list-sessions', () => listSessions(), []],
  ['listLiveSessions', 'list-panes', () => listLiveSessions(), { ok: true, live: [] }],
  ['listInputPanes', 'list-panes', () => listInputPanes(), { ok: true, live: [], activePids: new Map() }]
]

describe.skipIf(process.platform === 'win32')('a read probe that reaches the tmux server as it exits', () => {
  it.each(probes)('%s asks again and answers from the explicit absence', async (_probe, subcommand, read, expected) => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    const { stdout } = await pexec('tmux', ['-L', tmuxSocket(), 'display-message', '-p', '#{pid}'], { cwd: homedir() })
    server = Number(stdout.trim())
    process.kill(server, 'SIGSTOP')
    const answer = read().then(
      (value) => ({ value }),
      (error: unknown) => ({ error: String(error) })
    )
    await connected(subcommand)
    process.kill(server, 'SIGKILL')
    expect(await answer).toEqual({ value: expected })
  })
})

// The other phase of the same end. After the last session ends and before the server exits, the
// server is up with no session left, and tmux answers has-session and list-panes -a with "no current
// target" (exit 1). display-message exits 0 with nothing there, so isPaneLive and paneIdentity then
// ask has-session; list-sessions exits 0 with nothing, so listSessions is not in this table.
//
// exit-empty off holds a real server in that phase for as long as the test needs; exit-empty on lets
// it finish its own exit. The probe's pause between asks is the only fake timer (execFile's own
// timeout timer stays real), so the test sees each ask answered and decides what the next one meets.

// Taken while the timers are real: the test's own waits must not be faked.
const realSetTimeout = setTimeout
const realDelay = (ms: number): Promise<void> => new Promise((resolve) => realSetTimeout(resolve, ms))

async function tmux(...args: string[]): Promise<string> {
  return (await pexec('tmux', ['-L', tmuxSocket(), ...args], { cwd: homedir() })).stdout
}

/** A real server, held up with no session left. */
async function emptyServer(): Promise<void> {
  await newDetachedSession(NAME, tmpdir(), 'sleep 120')
  await tmux('set-option', '-s', 'exit-empty', 'off')
  server = Number((await tmux('display-message', '-p', '#{pid}')).trim())
  await killSession(NAME)
}

type Outcome = { value: unknown } | { error: string }

function start(read: () => Promise<unknown>): { answer: Promise<Outcome>; done: () => boolean } {
  let settled = false
  const answer = read().then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) })
  )
  void answer.then(() => (settled = true))
  return { answer, done: () => settled }
}

/** True once the probe waits in its pause (an ask was answered and it will ask again), false once it settled. */
async function paused(done: () => boolean): Promise<boolean> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (vi.getTimerCount() > 0) return true
    if (done()) return false
    await realDelay(5)
  }
  throw new Error('The probe neither paused nor settled within 5000 ms')
}

async function gone(pid: number): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch {
      return
    }
    await realDelay(10)
  }
  throw new Error(`The tmux server ${pid} did not exit within 5000 ms`)
}

const phaseProbes: [string, () => Promise<unknown>, unknown][] = [
  ['hasSession', () => hasSession(NAME), false],
  ['isPaneLive', () => isPaneLive(NAME), false],
  ['paneIdentity', () => paneIdentity(NAME), null],
  ['listLiveSessions', () => listLiveSessions(), { ok: true, live: [] }],
  ['listInputPanes', () => listInputPanes(), { ok: true, live: [], activePids: new Map() }]
]
const censuses = new Set(['listLiveSessions', 'listInputPanes'])

describe.skipIf(process.platform === 'win32')('a read probe that reaches a tmux server with no session left', () => {
  it.each(phaseProbes)(
    '%s: then the server is gone: it answers from the explicit absence',
    async (_probe, read, absent) => {
      await emptyServer()
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const probe = start(read)
      const pausedOnce = await paused(probe.done)
      await tmux('set-option', '-s', 'exit-empty', 'on')
      await gone(server)
      await vi.advanceTimersByTimeAsync(100)
      expect(await probe.answer).toEqual({ value: absent })
      expect(pausedOnce).toBe(true)
    }
  )

  it.each(phaseProbes)('%s: a server that stays there: the same error after three asks', async (name, read) => {
    await emptyServer()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const probe = start(read)
    const pauses: boolean[] = []
    for (let ask = 0; ask < 3; ask++) {
      pauses.push(await paused(probe.done))
      await vi.advanceTimersByTimeAsync(100)
    }
    const outcome = await probe.answer
    expect(JSON.stringify(outcome)).toContain('no current target')
    // A failed census read must be reported. Returning an empty result would mark live sessions as
    // gone.
    if (censuses.has(name)) expect(outcome).toMatchObject({ value: { ok: false } })
    else expect(outcome).toHaveProperty('error')
    expect(pauses).toEqual([true, true, false])
  })
})
