export const BLOCK_BEGIN =
  '<!-- VIBECHEMY:BEGIN — auto-generated from .vibechemy/MEMORY.md; edit that file, not this block -->'
export const BLOCK_END = '<!-- VIBECHEMY:END -->'

/** The context filename a given CLI command reads, or null if it has none (e.g. a shell). */
export function nativeFileName(command: string): string | null {
  const c = command.toLowerCase()
  if (c.includes('claude')) return 'CLAUDE.md'
  if (c.includes('gemini')) return 'GEMINI.md'
  // Codex, OpenCode, Antigravity and Kimi all read AGENTS.md for project context.
  if (c.includes('codex') || c.includes('opencode') || c.includes('agy') || c.includes('kimi')) return 'AGENTS.md'
  return null
}

/** The context files a CLI family can read. A project may hold several (one per family). */
export const NATIVE_CONTEXT_FILES = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'] as const

// Claude expands @path imports in CLAUDE.md. If it imports AGENTS.md, a full projection in both
// files would load twice. Keep the full block in the imported file and a pointer in the importer.
const IMPORT_LINE = /^[ \t]*@(\.\/)?([A-Za-z0-9_.-]+\.md)[ \t]*$/gm

/**
 * The sibling native context files that `content` @-imports (same directory only, deduped).
 * Only sibling CLAUDE/AGENTS/GEMINI files count — an import of some other doc is the project's
 * own business and never carries our block.
 */
export function importedNativeFiles(content: string): string[] {
  const found: string[] = []
  for (const m of content.matchAll(IMPORT_LINE)) {
    const name = m[2]
    const canonical = (NATIVE_CONTEXT_FILES as readonly string[]).find(
      (f) => f.toLowerCase() === name.toLowerCase()
    )
    if (canonical && !found.includes(canonical)) found.push(canonical)
  }
  return found
}

/** The one-line body left in an importer whose imported sibling carries the real block. */
export function pointerStubBody(canonicalFile: string): string {
  return `Shared project context lives in \`${canonicalFile}\`, which this file imports — Vibechemy keeps it there so it is not loaded twice.`
}

/** Insert or replace the managed block in `existing`, preserving everything outside it. */
export function mergeManagedBlock(existing: string, body: string): string {
  const block = `${BLOCK_BEGIN}\n${body.trim()}\n${BLOCK_END}`
  const begin = existing.indexOf(BLOCK_BEGIN)
  if (begin === -1) {
    const trimmed = existing.trimEnd()
    return trimmed.length ? `${trimmed}\n\n${block}\n` : `${block}\n`
  }
  const endIdx = existing.indexOf(BLOCK_END, begin)
  if (endIdx === -1) {
    // malformed (begin without end): replace from begin to EOF
    return `${existing.slice(0, begin)}${block}\n`
  }
  return `${existing.slice(0, begin)}${block}${existing.slice(endIdx + BLOCK_END.length)}`
}

/** Remove the managed block, returning the surrounding (user-authored) content, trimmed. */
export function stripManagedBlock(content: string): string {
  const begin = content.indexOf(BLOCK_BEGIN)
  if (begin === -1) return content
  const endIdx = content.indexOf(BLOCK_END, begin)
  if (endIdx === -1) return content.slice(0, begin).trim()
  return (content.slice(0, begin) + content.slice(endIdx + BLOCK_END.length)).trim()
}

/** One entry of the self-serve scope menu rendered into every brief. `path` is absolute so an
 *  agent in an isolated worktree reads the canonical file at the ORIGIN root on demand. */
export interface LearningMenuItem {
  slug: string
  description: string | null
  path: string
}

/** The structured learnings input for buildBrief: the pre-rendered (post-budget) markdown body,
 *  the governor's elision count for the honesty marker, and the full scope menu. */
export interface LearningsBrief {
  body: string
  elided: number
  /** Dir holding the unabridged scope files (the .vibechemy dir in legacy-only projects). */
  fullPath: string
  menu: LearningMenuItem[]
}

/** Assemble the markdown brief that goes inside the managed block. `includeProject:false`
 *  omits the project body (used for the file the memory was seeded from). Learnings, when
 *  present, are scoped: the body carries the SELECTED scopes (oldest elided under budget, with
 *  an honest marker), and the menu lists every scope with an absolute path so an agent can
 *  pull the one it needs instead of the fleet paying for all of them on every spawn. */
export function buildBrief(opts: {
  projectName: string
  pin?: string
  global: string
  project: string
  learnings?: LearningsBrief
  standards?: string
  includeProject?: boolean
}): string {
  const parts: string[] = []
  if (opts.pin && opts.pin.trim()) parts.push(opts.pin.trim())
  parts.push(`# Vibechemy — shared context for "${opts.projectName}"`)
  if (opts.global.trim()) parts.push(`## About me / my stack\n\n${opts.global.trim()}`)
  if (opts.includeProject !== false && opts.project.trim()) parts.push(`## This project\n\n${opts.project.trim()}`)
  // Coding standards are normative ("write code this way"), so they sit above the advisory learnings.
  if (opts.standards && opts.standards.trim())
    parts.push(`## Coding standards (follow these)\n\n${opts.standards.trim()}`)
  const learnings = opts.learnings
  if (learnings && (learnings.body.trim() || learnings.elided > 0)) {
    let section = '## Shared learnings (from other agents)'
    if (learnings.body.trim()) section += `\n\n${learnings.body.trim()}`
    if (learnings.elided > 0)
      section += `\n\n_${learnings.elided} older learning${learnings.elided === 1 ? '' : 's'} elided for size — the unabridged files live in \`${learnings.fullPath}\`. Read what your task needs._`
    parts.push(section)
  }
  if (learnings && learnings.menu.length > 0) {
    const items = learnings.menu.map(
      (m) => `- **${m.slug}**${m.description ? ` — ${m.description}` : ''} — \`${m.path}\``
    )
    parts.push(
      `_More project context on demand — read a scope file ONLY if your task touches it:_\n${items.join('\n')}`
    )
  }
  parts.push(
    '_Auto-projected by Vibechemy so every agent shares the same context. Edit `.vibechemy/MEMORY.md` (project) or `~/.vibechemy/GLOBAL.md` (global). **Discovered something durable? File it under the matching scope in `.vibechemy/learnings/<scope>.md` (unsure: `core.md`; in projects without a `learnings/` dir yet, `.vibechemy/LEARNINGS.md`) — but NEVER from inside an isolated worktree, where `.vibechemy/` edits are discarded at merge: workers without the note_learning tool REPORT the learning to their orchestrator in their final status, and the orchestrator files it.**_'
  )
  return parts.join('\n\n')
}
