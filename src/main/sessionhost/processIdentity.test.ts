import { expect, it, vi } from 'vitest'
import { inspectRecordedHost } from './processIdentity'

const pipe = '\\\\.\\pipe\\vc-host-012345abcdef'

it('retries cold Windows inspection once with a full budget and identifies only the generation id', async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error('timed out')).mockResolvedValue('different build 012345abcdef')
  expect(await inspectRecordedHost(42, pipe, 'win32', read)).toBe('ours')
  expect(read.mock.calls).toEqual([
    [42, 'win32', 15000],
    [42, 'win32', 15000]
  ])
  read.mockClear().mockResolvedValue('C:\\Windows\\System32\\PING.EXE -t localhost')
  expect(await inspectRecordedHost(42, pipe, 'win32', read)).toBe('not-ours')
  expect(read).toHaveBeenCalledOnce()
})

it.each(['win32', 'darwin'] as const)('keeps empty and failed OS inspection unknown on %s', async (platform) => {
  for (const read of [vi.fn().mockResolvedValue('  '), vi.fn().mockRejectedValue(new Error('denied'))]) {
    expect(await inspectRecordedHost(42, '/tmp/012345abcdef.s', platform, read)).toBe('unknown')
    expect(read).toHaveBeenCalledTimes(platform === 'win32' ? 2 : 1)
    expect(read).toHaveBeenCalledWith(42, platform, platform === 'win32' ? 15000 : 2500)
  }
})

it('leaves a live PID unidentified when its recorded socket has no generation id', async () => {
  const read = vi.fn().mockResolvedValue('unrelated command')
  expect(await inspectRecordedHost(process.pid, 'session-host.s', process.platform, read)).toBe('unknown')
  expect(read).not.toHaveBeenCalled()
})
