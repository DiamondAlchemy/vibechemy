import { expect, it } from 'vitest'
import { Terminal } from '@xterm/headless'
import { Screen } from './terminal'

async function query(term: Terminal, mode: number): Promise<string> {
  let reply = ''
  const sub = term.onData((data) => {
    reply += data
  })
  try {
    await new Promise<void>((done) => term.write('\x1b[?' + mode + '$p', done))
    return reply
  } finally {
    sub.dispose()
  }
}
const modeCases = [
  [66, '\x1b=', 1],
  [25, '\x1b[?25l', 2],
  ...[9, 1000, 1002, 1003, 1004, 1006, 1016, 1, 2004, 1049].map((mode) => [mode, '\x1b[?' + mode + 'h', 1] as const),
  ...[1005, 1015].map((mode) => [mode, '\x1b[?' + mode + 'h', 4] as const)
] as const
it.each(modeCases)('replays DEC mode %i into a fresh terminal', async (mode, sequence, status) => {
  const source = new Screen(40, 6)
  const viewer = new Terminal({ cols: 40, rows: 6, allowProposedApi: true })
  try {
    source.term.write(sequence)
    await source.flush()
    const snapshot = source.snapshot(5000)
    if (mode === 1005 || mode === 1015) expect(snapshot).toContain(sequence)
    viewer.write(snapshot)
    const expected = await query(source.term, mode)
    expect(expected).toBe('\x1b[?' + mode + ';' + status + '$y')
    expect(await query(viewer, mode)).toBe(expected)
  } finally {
    source.term.dispose()
    viewer.dispose()
  }
})

it('preserves visible rows in history on erase-display and prepends normal history to an alternate capture', async () => {
  const screen = new Screen(20, 3)
  try {
    screen.term.write('first\r\nsecond\r\nthird\x1b[H\x1b[2J')
    await screen.flush()
    expect(screen.capture(3)).toBe('first\nsecond\nthird\n\n\n\n')
    screen.term.write('primary\x1b[?1049h\x1b[HALT')
    await screen.flush()
    expect(screen.capture(2)).toBe('second\nthird\nALT\n\n\n')
  } finally {
    screen.term.dispose()
  }
})

it('clears the tracked mouse encoding and hidden cursor on a full terminal reset', async () => {
  const source = new Screen(40, 6)
  const restored = new Terminal({ cols: 40, rows: 6, allowProposedApi: true })
  try {
    source.term.write('\x1b[?1006h\x1b[?25l')
    await source.flush()
    const before = source.snapshot(10)
    expect(before).toContain('\x1b[?1006h')
    expect(before).toContain('\x1b[?25l')
    source.term.write('\x1bc')
    await source.flush()
    const after = source.snapshot(10)
    restored.write(after)
    expect(await query(restored, 1006)).toBe('\x1b[?1006;2$y')
    expect(await query(restored, 25)).toBe('\x1b[?25;1$y')
  } finally {
    source.term.dispose()
    restored.dispose()
  }
})

it('defaults the headless terminal to 10,000 history rows', () => {
  const screen = new Screen(20, 3)
  try {
    expect(screen.term.options.scrollback).toBe(10000)
  } finally {
    screen.term.dispose()
  }
})
