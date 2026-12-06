import { describe, it, expect } from 'vitest'
import { detectTrustPrompt, trustQuestionOnScreen, TRUST_PROMPTS } from './trustPrompt'

// In a fresh worktree, Claude’s trust dialog defaults to “No, exit”. The caret indicates the
// selected answer. Submitting a task while that answer is selected exits the agent successfully.
const CLAUDE_TRUST_PANE = `
 ─────────────────────────────────
  Accessing workspace:
  /private/tmp/mc-trust3-Mel8
  Quick safety check: Is this a project you created or one you trust? (Like your
  own code, a well-known open source project, or work from your team). If not,
  take a moment to review what's in this folder first.
  Claude Code'll be able to read, edit, and execute files here.
  Security guide
  ❯ No, exit
    Yes, I trust this folder
  Enter to confirm · Esc to cancel
`

// A normal ready pane — the thing that must NEVER be mistaken for a prompt, or every spawn would
// eat a stray Down/Enter before its task.
const CLAUDE_READY_PANE = `
  ▐▛███▛█   Claude Code v2.1.252
 ▝▜██████▀  Opus 5 with xhigh effort · Claude Max
   ▝▝ ▝▝    /private/tmp/mc-trust2-1U7Z
 ⚠ 5 MCP servers need authentication · run /mcp
 ─────────────────────────────────
 ❯
 ─────────────────────────────────
   auto mode on (shift+tab to cycle) · 2 agents                        /rc
`

describe('detectTrustPrompt', () => {
  it('detects the Claude Code trust dialog and answers it affirmatively', () => {
    const hit = detectTrustPrompt(CLAUDE_TRUST_PANE)
    expect(hit).not.toBeNull()
    // Down moves off the default "No, exit" onto "Yes, I trust this folder"; Enter confirms.
    expect(hit!.keys).toEqual(['Down', 'Enter'])
    expect(hit!.id).toBe('claude-trust')
  })

  it('does NOT fire on an ordinary ready pane', () => {
    // A false positive is worse than the bug: it would send a stray Down+Enter into a live agent.
    expect(detectTrustPrompt(CLAUDE_READY_PANE)).toBeNull()
  })

  it('does not fire on empty or whitespace pane text', () => {
    expect(detectTrustPrompt('')).toBeNull()
    expect(detectTrustPrompt('   \n  \n')).toBeNull()
  })

  it('requires BOTH the question and the affirmative option, not either alone', () => {
    // Prose that merely mentions trusting a folder (an agent discussing this very bug, say) must
    // not be treated as a live dialog.
    expect(detectTrustPrompt('I was reading about the "Yes, I trust this folder" dialog.')).toBeNull()
    expect(detectTrustPrompt('Quick safety check: is this a project you created or one you trust?')).toBeNull()
  })

  it('matches only the tail of a long scrollback, so old text cannot re-trigger it', () => {
    // The prompt scrolled away and the agent is now working: stale text higher in the buffer must
    // not make Vibechemy send keys into a running session.
    const stale = CLAUDE_TRUST_PANE + '\n'.repeat(60) + CLAUDE_READY_PANE
    expect(detectTrustPrompt(stale)).toBeNull()
  })

  it('exposes its patterns so a reworded dialog is a data change, not a logic change', () => {
    expect(TRUST_PROMPTS.length).toBeGreaterThan(0)
    expect(TRUST_PROMPTS[0].id).toBe('claude-trust')
  })
})

it.each([
  'The conversation says Yes, I trust this folder or No, exit.\n❯',
  CLAUDE_TRUST_PANE + CLAUDE_READY_PANE,
  CLAUDE_TRUST_PANE.replace('Quick safety check:', 'An assistant quoted:'),
  CLAUDE_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'More conversation'),
  CLAUDE_TRUST_PANE.replace('❯ No, exit\n    Yes, I trust this folder', '❯ Yes, I trust this folder\n    No, exit')
])('does not treat quoted dialog words or a stale dialog as the live prompt: %s', (text) => {
  expect(detectTrustPrompt(text)).toBeNull()
})

// The same dialog in a hidden 40x10 window (Windows, Claude 2.1.332): the question wraps and
// the "Yes" option is out of the visible rows, so the dialog cannot be answered from this text alone.
const NARROW_TRUST_PANE = `
Quick safety check: Is this a project
you created or one you trust? (Like
your own code, a well-known open
source project, or work from your
team). If not, take a moment to
review what's in this folder first.
Security guide
❯ No, exit
Enter to confirm · Esc to cancel
`

describe('trustQuestionOnScreen', () => {
  it('recognises the question a 40 by 10 pane shows without its Yes line, but never answers it', () => {
    expect(trustQuestionOnScreen(NARROW_TRUST_PANE)).toBe('folder trust: Quick safety check (selected: No, exit)')
    expect(detectTrustPrompt(NARROW_TRUST_PANE)).toBeNull()
  })

  it.each([
    ['the full dialog', CLAUDE_TRUST_PANE, 'folder trust: Quick safety check (selected: No, exit)'],
    [
      'numbered options',
      CLAUDE_TRUST_PANE.replace(
        '❯ No, exit\n    Yes, I trust this folder',
        '❯ 1. Yes, I trust this folder\n    2. No, exit'
      ),
      'folder trust: Quick safety check (selected: Yes, I trust this folder)'
    ],
    [
      'a wrapped footer',
      NARROW_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'Enter to confirm ·\nEsc to cancel'),
      'folder trust: Quick safety check (selected: No, exit)'
    ],
    [
      'a footer wrapped mid-word',
      NARROW_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'Enter to confirm · Esc to can\ncel'),
      'folder trust: Quick safety check (selected: No, exit)'
    ],
    [
      'a footer cut at the right edge',
      NARROW_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'Enter to confirm · Esc to'),
      'folder trust: Quick safety check (selected: No, exit)'
    ],
    ['no visible caret', NARROW_TRUST_PANE.replace('❯ No, exit', 'No, exit'), 'folder trust: Quick safety check'],
    [
      'the header out of view but both options visible',
      'take a moment to review\n❯ No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel',
      'folder trust: Quick safety check (selected: No, exit)'
    ]
  ])('recognises %s', (_name, text, expected) => {
    expect(trustQuestionOnScreen(text)).toBe(expected)
  })

  it.each([
    ['an ordinary ready pane', CLAUDE_READY_PANE],
    ['empty text', '  \n '],
    ['prose about the dialog', 'I was reading about "Quick safety check" and "No, exit".\n❯'],
    ['a dialog that has been answered', CLAUDE_TRUST_PANE + '\n'.repeat(60) + CLAUDE_READY_PANE],
    ['a dialog followed by the ready pane', CLAUDE_TRUST_PANE + CLAUDE_READY_PANE],
    ['conversation after the options', NARROW_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'More text')],
    ['text between the options and the footer', NARROW_TRUST_PANE.replace('❯ No, exit', '❯ No, exit\nSomething else')],
    ['a lone No option without the question', 'Pick one\n❯ No, exit\nEnter to confirm · Esc to cancel'],
    ['another dialog with the same footer', 'Quick safety check\n❯ Allow once\nEnter to confirm · Esc to cancel'],
    // Quoted lines in an agent's output, with neither the question nor a caret.
    [
      'three quoted lines without question or caret',
      'Here are the two options:\nNo, exit\nYes, I trust this folder\nEnter to confirm'
    ],
    ['both options without question or caret', 'No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel'],
    [
      'a last line that only starts like the footer',
      NARROW_TRUST_PANE.replace('Enter to confirm · Esc to cancel', 'Enter to confirm your choice')
    ],
    ['one option repeated under a caret', 'take a moment\n❯ No, exit\nNo, exit\nEnter to confirm · Esc to cancel']
  ])('does not report %s', (_name, text) => {
    expect(trustQuestionOnScreen(text)).toBeNull()
  })
})

it('accepts a wrapped live footer and an already-selected affirmative option', () => {
  const text = CLAUDE_TRUST_PANE.replace('❯ No, exit', '  No, exit')
    .replace('    Yes, I trust this folder', '  ❯ Yes, I trust this folder')
    .replace('Enter to confirm · Esc to cancel', 'Enter to confirm ·\nEsc to cancel')
  expect(detectTrustPrompt(text)?.keys).toEqual(['Enter'])
})
