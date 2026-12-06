import type { ContractGap } from './types'

/** The screen every capture case is drawn on. */
export const CAPTURE_SIZE = { cols: 40, rows: 6 }
export const CAPTURE_HISTORY = [0, 5, 100] as const

export interface CaptureCase {
  name: string
  /** Text the program writes; `bytes` are written after it, for input that is not valid UTF-8. */
  text: string
  bytes?: number[]
  /** The session host returns different capture text for this case. */
  gap?: ContractGap
  /**
   * Accept either capture for the cross-backend contract. The tmux-only check pins the exact
   * expected value.
   */
  weaker?: { name: string; also: [string, string, string] }
  /** tmux 3.6b's `capture-pane -p -S -N` for N = 0, 5 and 100. */
  expected: [string, string, string]
}

const lines = (prefix: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${prefix}-${i}\r\n`).join('')
const rows = (prefix: string, from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, i) => `${prefix}-${from + i}\n`).join('')
const same = (capture: string): [string, string, string] => [capture, capture, capture]
const blank = (count: number): string => '\n'.repeat(count)

export const CAPTURE_CASES: CaptureCase[] = [
  { name: 'plain lines', text: 'one\r\ntwo\r\nthree\r\n', expected: same('one\ntwo\nthree\n' + blank(3)) },
  {
    name: 'a line longer than the screen wraps onto a second row, rows not joined',
    text: 'x'.repeat(50) + '\r\n',
    expected: same('x'.repeat(40) + '\n' + 'x'.repeat(10) + '\n' + blank(4))
  },
  {
    name: 'an exact-width line followed by a newline',
    text: 'w'.repeat(40) + '\r\nafter\r\n',
    expected: same('w'.repeat(40) + '\nafter\n' + blank(4))
  },
  {
    name: 'an exact-width line with no newline continues on the next row',
    text: 'w'.repeat(40) + 'after\r\n',
    expected: same('w'.repeat(40) + '\nafter\n' + blank(4))
  },
  {
    name: 'blank rows between lines are kept',
    text: 'top\r\n\r\n\r\nbottom\r\n',
    expected: same('top\n\n\nbottom\n\n\n')
  },
  {
    name: 'trailing spaces are trimmed, leading spaces kept',
    text: 'trail   \r\n   lead\r\n',
    expected: same('trail\n   lead\n' + blank(4))
  },
  {
    name: 'tabs come back as tab characters',
    text: 'a\tb\tc\r\n',
    weaker: {
      name: 'tabs come back as tab characters or as the spaces to the next tab stop',
      also: same('a       b       c\n' + blank(5))
    },
    expected: same('a\tb\tc\n' + blank(5))
  },
  {
    name: 'wide characters; one that does not fit the last column moves to the next row',
    text: '漢字かな\r\n' + 'x'.repeat(39) + '字\r\n',
    expected: same('漢字かな\n' + 'x'.repeat(39) + '\n字\n' + blank(3))
  },
  { name: 'emoji: ZWJ sequence, VS16, flag', text: '👩‍💻 ❤️ 🇪🇸\r\n', expected: same('👩‍💻 ❤️ 🇪🇸\n' + blank(5)) },
  {
    name: 'glyphs agent CLIs draw',
    text: '● ❯ ⏺ ✻ │ ─ ⎿ ✓ ✗ ⏵⏵ ›\r\n',
    expected: same('● ❯ ⏺ ✻ │ ─ ⎿ ✓ ✗ ⏵⏵ ›\n' + blank(5))
  },
  { name: 'combining marks', text: 'e\u0301 a\u0308\r\n', expected: same('e\u0301 a\u0308\n' + blank(5)) },
  {
    name: 'colour and bold are dropped',
    text: '\x1b[31mred\x1b[0m \x1b[1;48;2;10;20;30mbold\x1b[0m\r\n',
    expected: same('red bold\n' + blank(5))
  },
  { name: 'cursor addressing', text: '\x1b[3;5Hat3,5\x1b[1;1Hhome', expected: same('home\n\n    at3,5\n' + blank(3)) },
  {
    name: 'erase to end of line',
    text: 'erase me\r\x1b[Kkept\r\nabcdef\x1b[3D\x1b[0K\r\n',
    expected: same('kept\nabc\n' + blank(4))
  },
  { name: 'delete characters', text: 'abcdef\x1b[4D\x1b[2P\r\n', expected: same('abef\n' + blank(5)) },
  { name: 'insert lines', text: 'l1\r\nl2\r\nl3\x1b[2;1H\x1b[1L', expected: same('l1\n\nl2\nl3\n' + blank(2)) },
  { name: 'reverse index at the top', text: 'r1\r\nr2\x1b[H\x1bMtop', expected: same('top\nr1\nr2\n' + blank(3)) },
  {
    name: 'BEL and NUL leave nothing, backspace moves back',
    text: 'a\x07b\x08c\x00d\r\n',
    expected: same('acd\n' + blank(5))
  },
  {
    name: 'a byte that is not UTF-8 becomes U+FFFD',
    text: 'caf',
    bytes: [0xe9, 0x0d, 0x0a],
    expected: same('caf\ufffd\n' + blank(5))
  },
  {
    name: 'more rows than the screen fill history',
    text: lines('row', 30),
    expected: [rows('row', 25, 29) + '\n', rows('row', 20, 29) + '\n', rows('row', 0, 29) + '\n']
  },
  {
    name: 'alternate screen entered then left leaves the primary screen as it was',
    text: 'before\r\n\x1b[?1049halt screen\x1b[?1049lafter\r\n',
    expected: same('before\nafter\n' + blank(4))
  },
  {
    name: 'clear screen and scrollback (ED2 then ED3) leaves only what came after',
    text: lines('pre', 10) + '\x1b[H\x1b[2J\x1b[3Jpost\r\n',
    expected: same('post\n' + blank(5))
  },
  {
    name: 'a cleared screen (ED2) keeps its rows in history',
    text: lines('pre', 10) + '\x1b[H\x1b[2Jpost\r\n',
    expected: ['post\n' + blank(5), rows('pre', 5, 9) + 'post\n' + blank(5), rows('pre', 0, 9) + 'post\n' + blank(5)]
  },
  {
    name: 'the alternate screen is captured below the primary history',
    text: lines('prim', 10) + '\x1b[?1049h\x1b[Halt\r\n',
    expected: ['alt\n' + blank(5), rows('prim', 0, 4) + 'alt\n' + blank(5), rows('prim', 0, 4) + 'alt\n' + blank(5)]
  },
  {
    name: 'rows scrolled out of a region below the first row go to history',
    text: 'head\r\n\x1b[2;4r\x1b[2;1H' + lines('sr', 8) + '\x1b[r',
    gap: 'd.scrollRegion',
    expected: [
      'head\nsr-6\nsr-7\n' + blank(3),
      rows('sr', 1, 5) + 'head\nsr-6\nsr-7\n' + blank(3),
      rows('sr', 0, 5) + 'head\nsr-6\nsr-7\n' + blank(3)
    ]
  }
]
