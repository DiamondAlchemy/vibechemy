import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { classifyTransportDelivery, isTextStaged, composerExcerpt } from './sendDelivery'

describe('classifyTransportDelivery', () => {
  it('reports only transport-observable outcomes', () => {
    expect(classifyTransportDelivery({ enterSent: true, paneLive: true })).toBe('enter-sent')
    expect(classifyTransportDelivery({ enterSent: false, paneLive: true })).toBe('send-failed')
    expect(classifyTransportDelivery({ enterSent: true, paneLive: false })).toBe('pane-gone')
    expect(classifyTransportDelivery({ enterSent: false, paneLive: false })).toBe('pane-gone')
  })
})

const frame = (name: string): string => readFileSync(new URL(`./fixtures/${name}.txt`, import.meta.url), 'utf8')
const brief = 'PROBE 1 BRIEF. Reply with exactly one line: GOT first=PROBE'

describe('composer read-back from Claude Code 2.1.300 frames', () => {
  it.each(['claude-submitted-long', 'claude-submitted-short', 'claude-queued-fragment'])(
    'does not mistake transcript text or a stale expand hint for staged input: %s',
    (name) => {
      expect(isTextStaged(frame(name), brief)).toBe(false)
    }
  )
  it('recognises a paste placeholder in the active composer', () => {
    const staged = frame('claude-submitted-long').replace(/❯\u00a0\n/g, '❯ [Pasted text #1 +39 lines]\n')
    expect(isTextStaged(staged, brief)).toBe(true)
  })
  it('recognises short input only in the active composer, with normalised whitespace', () => {
    const staged = frame('claude-submitted-short').replace(/❯\u00a0\n/g, `❯ ${brief.replaceAll(' ', '  ')}\n`)
    expect(isTextStaged(staged, brief)).toBe(true)
    expect(isTextStaged(staged, 'a completely different task')).toBe(false)
  })
  it('does not accept the queued fragment as the complete brief', () => {
    const staged = frame('claude-queued-fragment').replace(
      'Press up to edit queued messages',
      'a worker task description and to pad the payload.'
    )
    expect(isTextStaged(staged, brief)).toBe(false)
  })
  it('supports Codex, legacy Claude and unmarked composers', () => {
    for (const marker of ['› ', '│ > ', '$ ']) expect(isTextStaged(`${marker}${brief}`, brief)).toBe(true)
    expect(isTextStaged('❯ [Pasted text #2 +10 lines]', '')).toBe(false)
  })
  it.each([
    ['ok', 'Try "look up a file"'],
    ['go', 'Try "go to definition"'],
    ['work', 'Try "how does <filepath> work?"'],
    ['hello', 'Try "say hello"']
  ])('requires the short prefix %s at the start of the composer', (text, hint) => {
    expect(isTextStaged(`❯ ${hint}`, text)).toBe(false)
    expect(isTextStaged(`❯ ${text}`, text)).toBe(true)
    expect(isTextStaged(`❯   ${text}  please`, `  ${text}  `)).toBe(true)
    expect(isTextStaged(`❯ please ${text}`, text)).toBe(false)
  })
  it('bounds diagnostics to the last six nonempty lines and 400 characters', () => {
    expect(composerExcerpt('old\n\n1\n2\n3\n4\n5\n6\n')).toBe('1\n2\n3\n4\n5\n6')
    expect(composerExcerpt('x'.repeat(1000))).toHaveLength(400)
  })
})

// Inline frames model the Codex composer and its staged-input dialog.
const codexBrief =
  'PROBE CODEX BRIEF line one of three. Do nothing, just wait.\nITEM 001: second line of the probe text.\nITEM 002: third line of the probe text.'
describe('Codex inline paste read-back', () => {
  it('recognises the inline multiline paste without a placeholder', () => {
    expect(isTextStaged(frame('codex-staged-inline'), codexBrief)).toBe(true)
  })
  it('ignores the echoed prompt once the last composer shows its hint', () => {
    expect(isTextStaged(frame('codex-submitted-inline'), codexBrief)).toBe(false)
  })
  it('recognises a scrolled narrow composer by the staged tail', () => {
    // A ~40-col pane wrapped the task and scrolled its head out of the composer; only the tail shows.
    const task =
      'Open the sample outline and check its headings in order. Write its section count and title, then begin.'
    expect(isTextStaged(frame('codex-narrow-scrolled'), task)).toBe(true)
    expect(isTextStaged(frame('codex-narrow-scrolled'), 'a task whose tail is entirely different')).toBe(false)
  })
  it('selects the composer after a highlighted startup dialog option', () => {
    const snapshot = frame('codex-dialog-composer')
    expect(isTextStaged(snapshot, codexBrief)).toBe(true)
    expect(isTextStaged(snapshot, '1. Set up security')).toBe(false)
    // An empty composer can show its hint and the dialog glyph together. Remove both the task head
    // and tail to distinguish the hint from scrolled, staged input.
    const emptied = snapshot
      .split('\n')
      .filter((line) => !line.includes('PROBE CODEX BRIEF') && !line.includes('ITEM 00'))
      .join('\n')
      .replace('› 1. Set up security', '› 1. Set up security\n\n› Ask Codex to do anything')
    expect(isTextStaged(emptied, codexBrief)).toBe(false)
  })
})
