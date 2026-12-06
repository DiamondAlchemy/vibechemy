import { EventEmitter } from 'node:events'
import { boundedWriter, PendingHandshakes } from './limits'
import { expect, it, vi } from 'vitest'
import { parseArgs } from './args'
import { replyWriter, socketViewer } from './server'
import { Socket } from 'node:net'
import { encodeLine } from '../../shared/sessionhost/framing'

it('parses only the documented switches, rejects missing and duplicate values', () => {
  expect(parseArgs(['--log', 'log', '--socket', 's', '--exit-when-empty', '--token-file', 't'])).toEqual({
    scrollback: 10000,
    socket: 's',
    tokenFile: 't',
    exitWhenEmpty: true,
    log: 'log'
  })
  expect(parseArgs(['--socket', 's', '--token-file', 't'])).toEqual({
    scrollback: 10000,
    socket: 's',
    tokenFile: 't',
    exitWhenEmpty: false
  })
  for (const argv of [
    [],
    ['--socket'],
    ['--socket', '--token-file', 't'],
    ['--socket', 's', '--token-file', 't', '--bad'],
    ['--socket', 's', '--socket', 'b', '--token-file', 't']
  ])
    expect(() => parseArgs(argv)).toThrow()
})
it('drops a viewer at the wire byte limit with exactly one overflow event', () => {
  const data = { event: 'data', data: 'λ' } as const
  const size = Buffer.byteLength(encodeLine(data))
  const socket = { writableLength: 0, write: vi.fn(), destroyed: false, writableEnded: false }
  const end = vi.fn()
  const v = socketViewer(socket, end, size)
  expect(v.send(data)).toBe(true)
  // The first write has not drained.
  expect(v.send(data)).toBe(false)
  expect(v.send(data)).toBe(false)
  expect(socket.write.mock.calls).toEqual([[encodeLine(data), expect.any(Function)]])
  expect(end.mock.calls).toEqual([[encodeLine({ event: 'overflow' })]])
})

it('excludes even an outstanding snapshot from the live viewer budget', () => {
  const socket = { writableLength: 0, write: vi.fn(), destroyed: false, writableEnded: false }
  const v = socketViewer(socket, vi.fn(), 100)
  expect(v.send({ event: 'snapshot', data: 'x'.repeat(1000), cols: 80, rows: 6 })).toBe(true)
  socket.writableLength = 1100
  expect(v.send({ event: 'data', data: 'live' })).toBe(true)
})

it('accounts for undrained reply bytes and releases the budget on write completion', () => {
  const socket = { write: vi.fn() }
  const write = boundedWriter(socket, 4)
  expect(write('éé')).toBe(true)
  expect(write('a')).toBe(false)
  socket.write.mock.calls[0][1]()
  expect(write('1234')).toBe(true)
})

it('waits for socket drain and disconnects only on a write stall', async () => {
  const socket = new Socket()
  vi.spyOn(socket, 'write').mockReturnValue(false)
  const message = { id: 9, ok: true, result: 'one' } as const
  try {
    const replies = replyWriter(socket, Buffer.byteLength(encodeLine(message)))
    replies.send(message)
    const first = replies.draining
    expect(first).toBeInstanceOf(Promise)
    expect(socket.timeout).toBe(5000)
    socket.emit('drain')
    await first
    expect(replies.draining).toBeUndefined()
    expect(socket.timeout).toBe(0)
    socket.emit('timeout')
    expect(socket.destroyed).toBe(false)

    replies.send(message)
    expect(socket.destroyed).toBe(false)
    const stalled = replies.draining
    socket.emit('timeout')
    expect(socket.destroyed).toBe(true)
    await stalled
  } finally {
    socket.destroy()
  }
})

it('allows 64 pending handshakes and releases slots on proof, close or a five-second deadline', () => {
  vi.useFakeTimers()
  try {
    const pending = new PendingHandshakes()
    const peers = Array.from({ length: 65 }, () => Object.assign(new EventEmitter(), { destroy: vi.fn() }))
    const releases = peers.slice(0, 64).map((peer) => pending.admit(peer))
    expect(releases.every(Boolean)).toBe(true)
    expect(pending.admit(peers[64])).toBeUndefined()
    releases[0]!()
    peers[1].emit('close')
    expect(pending.admit(peers[64])).toBeTypeOf('function')
    vi.advanceTimersByTime(4999)
    expect(peers[2].destroy).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(peers[2].destroy).toHaveBeenCalledTimes(1)
    expect(peers[0].destroy).not.toHaveBeenCalled()
    expect(peers[1].destroy).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('parses a scrollback row count including zero', () => {
  const args = ['--socket', 's', '--token-file', 't', '--scrollback']
  for (const rows of [0, 123, 50000, 100000]) expect(parseArgs([...args, String(rows)]).scrollback).toBe(rows)
  for (const rows of ['-1', '1.5', 'NaN', 'Infinity', '100001', '9007199254740992'])
    expect(() => parseArgs([...args, rows])).toThrow(/scrollback/i)
})
