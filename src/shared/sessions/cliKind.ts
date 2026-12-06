/** True iff a preset command launches the claude CLI (revive can then restore the
 *  conversation via /resume instead of replaying the preset opening prompt). */
export function isClaudeCli(command: string): boolean {
  const first = command.trim().split(/\s+/)[0] ?? ''
  return first === 'claude' || first.endsWith('/claude')
}

/** Match line-leading input glyphs, not a mention of the glyph in a startup banner. */
export function hasCliComposer(command: string, snapshot: string): boolean {
  if (isClaudeCli(command)) return /^\s*(?:❯|│\s*>)(?:\s|$)/mu.test(snapshot)
  const first = command.trim().split(/\s+/)[0] ?? ''
  if (first === 'codex' || first.endsWith('/codex')) return /^\s*›(?:\s|$)/mu.test(snapshot)
  return true
}
