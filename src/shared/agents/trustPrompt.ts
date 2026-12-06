/**
 * Claude Code can ask whether to trust a newly opened directory, including a freshly created
 * worktree. The dialog looks stable to the readiness probe, but Enter on the default “No, exit”
 * selection terminates the agent. Check the current prompt and its caret before sending the first
 * task.
 *
 * The skip-permissions flag does not suppress the trust dialog. Persist trust for task-carrying
 * spawns and account switches through the same locked, atomic writer as other CLI config edits. The
 * detector is the fallback when persistence is unavailable. Kimi and Cursor use their preset-level
 * trust flags.
 */

export interface TrustPrompt {
  /** Stable id for logging and tests. */
  id: string
  header: string
  footer: string
  /** Ordered option lines, not substrings in conversation prose. */
  needles: string[]
  /** tmux key names sent in order to accept. */
  keys: string[]
}

export const TRUST_PROMPTS: TrustPrompt[] = [
  {
    id: 'claude-trust',
    header: 'Quick safety check',
    footer: 'Enter to confirm · Esc to cancel',
    needles: ['No, exit', 'Yes, I trust this folder'],
    // Down moves off the default "No, exit"; Enter confirms "Yes, I trust this folder".
    keys: ['Down', 'Enter']
  }
]

/**
 * How much of the pane tail counts as "live". The dialog occupies the bottom of the screen while
 * it is up, so only the tail is evidence. Matching the whole buffer would let a scrolled-away
 * prompt — or an agent that merely printed the words — trigger a stray Down+Enter into a working
 * session, which is a worse failure than the bug being fixed.
 */
export const TRUST_TAIL_LINES = 25

/**
 * Detect a live trust dialog in captured pane text, or null when there is none.
 *
 * Deliberately conservative: null is the safe answer, because a miss just reproduces today's
 * behaviour (the task is typed as before) while a false positive injects keystrokes into a
 * running agent.
 */
function tailLines(paneText: string): string[] {
  return paneText
    .trimEnd()
    .split(/\r?\n/)
    .slice(-TRUST_TAIL_LINES)
    .map((line) => line.trim())
    .filter(Boolean)
}

export function detectTrustPrompt(paneText: string): TrustPrompt | null {
  if (!paneText || !paneText.trim()) return null
  const lines = tailLines(paneText)
  for (const prompt of TRUST_PROMPTS) {
    // Narrow panes can wrap the footer; it must still end the captured screen.
    const footerLines = [1, 2].find((n) => lines.slice(-n).join(' ') === prompt.footer)
    if (!footerLines) continue
    const optionsAt = lines.length - footerLines - prompt.needles.length
    if (
      optionsAt < 1 ||
      !lines.slice(0, optionsAt).some((line) => line === prompt.header || line.startsWith(prompt.header + ':'))
    )
      continue
    const options = lines.slice(optionsAt, optionsAt + prompt.needles.length)
    if (!options.every((line, i) => line.replace(/^❯\s*/, '') === prompt.needles[i])) continue
    const selected = options.flatMap((line, i) => (line.startsWith('❯') ? [i] : []))
    if (selected.length !== 1) continue
    return { ...prompt, keys: selected[0] === 1 ? ['Enter'] : prompt.keys }
  }
  return null
}

/**
 * What a pane waits for when it shows a live trust dialog, even one a short or narrow pane cannot
 * show in full (an option scrolled out of view, a wrapped or cut footer); null otherwise.
 * Reporting only: with an option out of view the keys cannot be known, so nothing answers from
 * this. The options must sit directly above a footer that ends the screen, under the question,
 * or all be visible with one highlighted when the question itself is out of view.
 */
export function trustQuestionOnScreen(paneText: string): string | null {
  if (!paneText || !paneText.trim()) return null
  const lines = tailLines(paneText)
  const option = (line: string): string => line.replace(/^❯\s*/, '').replace(/^\d+\.\s+/, '')
  for (const prompt of TRUST_PROMPTS) {
    const lead = prompt.footer.split(' · ')[0]
    // A narrow pane wraps the footer at a word or mid-word.
    const footerLines = [1, 2].find((n) =>
      [' ', ''].some((glue) => {
        const footer = lines.slice(-n).join(glue)
        return footer.startsWith(lead) && prompt.footer.startsWith(footer)
      })
    )
    if (!footerLines) continue
    let first = lines.length - footerLines
    while (first > 0 && prompt.needles.includes(option(lines[first - 1]))) first--
    const options = lines.slice(first, lines.length - footerLines)
    if (!options.length) continue
    const asked = lines.slice(0, first).some((line) => line === prompt.header || line.startsWith(prompt.header + ':'))
    const selected = options.find((line) => line.startsWith('❯'))
    if (!asked && (!selected || new Set(options.map(option)).size < prompt.needles.length)) continue
    return `folder trust: ${prompt.header}${selected ? ` (selected: ${option(selected)})` : ''}`
  }
  return null
}
