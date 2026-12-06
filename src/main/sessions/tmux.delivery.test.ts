import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import { sendKeys, sendKeysNoEnter, sendKey, setTmuxSocket } from './tmux'

let pasted: string[]
let captures: string[]
let enters: number
let loads: number
let live: boolean
let fail: string | undefined
let afterEnter: string | undefined
let loadInput: string

beforeEach(() => {
  vi.useFakeTimers()
  setTmuxSocket('mc-send-unit')
  pasted = []
  captures = []
  enters = 0
  loads = 0
  live = true
  fail = undefined
  afterEnter = '❯ '
  loadInput = ''
  exec.mockReset().mockImplementation((_file, args, opts, cb) => {
    expect(opts.timeout).toBeGreaterThan(0)
    expect(opts.timeout).toBeLessThanOrEqual(10000)
    if (cb) {
      loads++
      return {
        stdin: {
          on: () => {},
          end: (text: string) => {
            loadInput = text
            cb(fail === 'load-buffer' ? new Error('load failed') : null)
          }
        }
      }
    }
    const command = args[2]
    if (fail === command) return Promise.reject(Object.assign(new Error('tmux timed out'), { killed: true }))
    let stdout = ''
    if (command === 'paste-buffer') pasted.push(loadInput)
    if (command === 'send-keys' && args.at(-1) === 'Enter') enters++
    if (command === 'capture-pane')
      stdout = captures.shift() ?? (enters && afterEnter !== undefined ? afterEnter : `❯ ${loadInput}`)
    if (command === 'display-message') stdout = live ? '0' : '1'
    return Promise.resolve({ stdout, stderr: '' })
  })
})
afterEach(() => vi.useRealTimers())

async function send(text = 'A full task'): ReturnType<typeof sendKeys> {
  const pending = sendKeys('worker', text)
  await vi.runAllTimersAsync()
  return pending
}

describe('verified tmux send', () => {
  it('loads stdin, exits copy-mode, uses a unique bracketed paste buffer and verifies submission', async () => {
    expect(await send('--literal\nsecond line')).toEqual({ delivery: 'submitted' })
    expect(pasted).toEqual(['--literal\nsecond line'])
    expect(enters).toBe(1)
    const calls = exec.mock.calls.map((call) => call[1])
    expect(calls[0]).toEqual(['-L', 'mc-send-unit', 'send-keys', '-t', 'worker', '-X', 'cancel'])
    const load = calls.find((args) => args[2] === 'load-buffer')
    const paste = calls.find((args) => args[2] === 'paste-buffer')
    expect(paste).toEqual(['-L', 'mc-send-unit', 'paste-buffer', '-p', '-d', '-b', load[4], '-t', 'worker'])
    await sendKeysNoEnter('other', 'second')
    const buffers = exec.mock.calls.filter((call) => call[1][2] === 'load-buffer').map((call) => call[1][4])
    expect(new Set(buffers).size).toBe(2)
  })
  it('retries a lost paste once and never submits when staging was not observed', async () => {
    captures = Array(30).fill('❯ ')
    expect(await send()).toEqual({ delivery: 'not-staged', composer: '❯ ' })
    expect(loads).toBe(2)
    expect(enters).toBe(0)
  })
  it('does not duplicate a slow first paste that appears during the second settle', async () => {
    captures = ['❯ ', '❯ ', '❯ ', '❯ A full task', '❯ A full task', '❯ A full task']
    expect(await send()).toEqual({ delivery: 'submitted' })
    expect(loads).toBe(1)
  })
  it('bounds settling even while the rest of a busy pane keeps changing', async () => {
    captures = Array.from({ length: 13 }, (_, i) => `${String(i % 10).repeat(40)}\n❯ A full task`)
    const start = Date.now()
    expect(await send()).toEqual({ delivery: 'submitted' })
    expect(Date.now() - start).toBe(3250)
    expect(enters).toBe(1)
  })
  it('retries Enter only once then reports the staged composer', async () => {
    afterEnter = undefined
    expect(await send()).toEqual({ delivery: 'staged', composer: '❯ A full task' })
    expect(enters).toBe(2)
    expect(loads).toBe(1)
  })
  it('reports enter-sent for empty text and still cancels copy-mode', async () => {
    expect(await send('')).toEqual({ delivery: 'enter-sent' })
    expect(enters).toBe(1)
    expect(loads).toBe(0)
    expect(exec.mock.calls[0][1]).toContain('cancel')
  })
  it('keeps zsh echo on the transport-only path without another paste or Enter', async () => {
    captures = Array(3).fill('% echo hi')
    afterEnter = '% echo hi\nhi\n% '
    expect(await send('echo hi')).toEqual({ delivery: 'enter-sent' })
    expect(pasted).toEqual(['echo hi'])
    expect(enters).toBe(1)
    // No post-Enter read-back: the command echo is not evidence that the shell still has input.
    expect(exec.mock.calls.filter((call) => call[1][2] === 'capture-pane')).toHaveLength(3)
  })
  it('does not retry a paste when an unmarked pane does not echo its input', async () => {
    captures = Array(3).fill('% ')
    expect(await send('echo hi')).toEqual({ delivery: 'enter-sent' })
    expect(loads).toBe(1)
    expect(enters).toBe(1)
  })
  it('does not mistake capture failure for a submitted prompt', async () => {
    fail = 'capture-pane'
    expect(await send()).toEqual({ delivery: 'send-failed', error: 'tmux timed out' })
    expect(enters).toBe(0)
  })
  it.each(['load-buffer', 'paste-buffer', 'send-keys'])(
    'surfaces %s failures and never waits indefinitely',
    async (command) => {
      fail = command
      expect(await send()).toMatchObject({ delivery: 'send-failed' })
      expect(enters).toBe(0)
    }
  )
  it('reports retained dead panes', async () => {
    live = false
    expect(await send()).toEqual({ delivery: 'pane-gone' })
  })
  it('insert-only pastes without Enter', async () => {
    await sendKeysNoEnter('worker', 'review me')
    expect(pasted).toEqual(['review me'])
    expect(enters).toBe(0)
  })
  it('permits single numeric picker keys but rejects key sequences', async () => {
    await sendKey('worker', '2')
    await expect(sendKey('worker', 'Enter; kill-server')).rejects.toThrow('not a bare key name')
  })
})
