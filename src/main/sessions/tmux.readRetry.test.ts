import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', () => ({
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import {
  hasSession,
  isPaneLive,
  killSession,
  listInputPanes,
  listLiveSessions,
  listSessions,
  newDetachedSession,
  paneIdentity,
  sendKey,
  setTmuxSocket
} from './tmux'
setTmuxSocket('mc-read-retry-unit')

const failure = (stderr: string, code: unknown = 1): Error =>
  Object.assign(new Error(`Command failed: tmux\n${stderr}`), { code, stderr: `${stderr}\n` })
// The two answers a query can get while the server ends after its last session.
const ENDING = ['server exited unexpectedly', 'no current target']
const noServer = (): Error => failure('no server running on /tmp/tmux-501/mc-read-retry-unit')

function responses(...values: (string | Error)[]): void {
  exec.mockReset()
  for (const v of values) {
    if (v instanceof Error) exec.mockRejectedValueOnce(v)
    else exec.mockResolvedValueOnce({ stdout: v, stderr: '' })
  }
}

/** Run a probe to its end: the retry pause is a timer. */
async function settle<T>(read: () => Promise<T>): Promise<{ value: T } | { error: string }> {
  const answer = read().then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) })
  )
  await vi.runAllTimersAsync()
  return answer
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

// [probe, a live answer from tmux, what the probe returns for it, what it returns for the explicit absence]
const probes: [string, () => Promise<unknown>, string, unknown, unknown][] = [
  ['hasSession', () => hasSession('w'), '', true, false],
  ['isPaneLive', () => isPaneLive('w'), '0\n', true, false],
  ['paneIdentity', () => paneIdentity('w'), '0 412 %3\n', { paneId: '%3', pid: 412 }, null],
  ['listSessions', () => listSessions(), 'w\n', ['w'], []],
  ['listLiveSessions', () => listLiveSessions(), '0 w\n', { ok: true, live: ['w'] }, { ok: true, live: [] }],
  [
    'listInputPanes',
    () => listInputPanes(),
    '0 412 1 1 w\n',
    { ok: true, live: ['w'], activePids: new Map([['w', 412]]) },
    { ok: true, live: [], activePids: new Map() }
  ]
]
const censuses = new Set(['listLiveSessions', 'listInputPanes'])

describe.each(ENDING)('a read probe told "%s" asks again', (message) => {
  const ending = (): Error => failure(message)

  it.each(probes)('%s: then the explicit absence', async (_probe, read, _live, _value, absentValue) => {
    responses(ending(), noServer())
    expect(await settle(read)).toEqual({ value: absentValue })
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it.each(probes)('%s: then the live truth', async (_probe, read, live, value) => {
    responses(ending(), ending(), live)
    expect(await settle(read)).toEqual({ value })
    expect(exec).toHaveBeenCalledTimes(3)
  })

  it.each(probes)('%s: at most twice, then the same error', async (probe, read) => {
    responses(ending(), ending(), ending(), '')
    const outcome = await settle(read)
    expect(exec).toHaveBeenCalledTimes(3)
    // A failed census read must be reported. Returning an empty result would mark live sessions as
    // gone.
    if (censuses.has(probe)) expect(outcome).toMatchObject({ value: { ok: false } })
    expect(JSON.stringify(outcome)).toContain(message)
  })

  it('asks again only after a pause, never at once', async () => {
    responses(ending(), noServer())
    const answer = hasSession('w')
    await vi.advanceTimersByTimeAsync(99)
    expect(exec).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(exec).toHaveBeenCalledTimes(2)
    expect(await answer).toBe(false)
  })
})

describe('anything else is asked once', () => {
  it.each([
    ['another exit 1 message', () => failure('lost server')],
    ['the same message with another exit code', () => failure('server exited unexpectedly', 2)],
    ['no current target with another exit code', () => failure('no current target', 2)],
    ['a timeout', () => Object.assign(new Error('tmux timed out'), { killed: true, code: null })],
    ['a spawn failure', () => new Error('fork failed')]
  ])('%s', async (_case, error) => {
    for (const [probe, read] of probes) {
      responses(error(), '')
      const outcome = await settle(read)
      expect(exec, probe).toHaveBeenCalledTimes(1)
      if (censuses.has(probe)) expect(outcome, probe).toMatchObject({ value: { ok: false } })
      else expect(outcome, probe).toHaveProperty('error')
    }
  })
})

describe.each(ENDING)('kill and key writes told "%s" are never repeated', (message) => {
  it.each([
    ['killSession', () => killSession('w')],
    ['sendKey', () => sendKey('w', 'Enter')]
  ])('%s', async (_write, write) => {
    responses(failure(message), '')
    expect(await settle(write)).toMatchObject({ error: expect.stringContaining(message) })
    expect(exec).toHaveBeenCalledTimes(1)
  })
})

describe('new-session reaching the previous server during shutdown', () => {
  const exited = (): Error => failure('server exited unexpectedly')
  const create = (): Promise<void> => newDetachedSession('worker', '/tmp', 'exec /bin/sleep 120', true)
  const commands = (): string[][] => exec.mock.calls.map(([, args]) => args.slice(2))

  it.each([false, true])('checks the exact session before repeating a create (already exists: %s)', async (exists) => {
    responses(exited(), exists ? '' : noServer())
    exec.mockResolvedValue({ stdout: '', stderr: '' })
    await create()
    const calls = commands()
    expect(calls[0][0]).toBe('new-session')
    expect(calls[1]).toEqual(['has-session', '-t', '=worker'])
    expect(calls.filter(([cmd]) => cmd === 'new-session')).toHaveLength(exists ? 1 : 2)
    if (!exists) expect(calls[2]).toEqual(calls[0])
    expect(calls.filter((args) => args.includes('mouse'))).toEqual([['set-option', '-g', 'mouse', 'on']])
    expect(calls.filter((args) => args.includes('respawn-pane'))).toHaveLength(1)
  })

  it('throws the third ending answer after two confirmed repeats', async () => {
    const last = exited()
    responses(exited(), noServer(), exited(), noServer(), last)
    await expect(create()).rejects.toBe(last)
    expect(commands().map(([cmd]) => cmd)).toEqual([
      'new-session',
      'has-session',
      'new-session',
      'has-session',
      'new-session'
    ])
  })

  it.each([
    failure('duplicate session: worker'),
    failure('server exited unexpectedly: more detail'),
    failure('server exited unexpectedly', 2),
    failure('no current target')
  ])('propagates a different create error immediately: %s', async (error) => {
    responses(error)
    await expect(create()).rejects.toBe(error)
    expect(exec).toHaveBeenCalledTimes(1)
  })

  it('propagates an inconclusive existence check without another create', async () => {
    const error = failure('permission denied')
    responses(exited(), error)
    await expect(create()).rejects.toBe(error)
    expect(commands().map(([cmd]) => cmd)).toEqual(['new-session', 'has-session'])
  })
})
