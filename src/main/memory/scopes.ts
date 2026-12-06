// Scoped learnings — pure selection/parsing/budget logic (no IO, unit-testable).
//
// Learnings live as one markdown file per SCOPE under `.vibechemy/learnings/<scope>.md`,
// with the legacy flat `.vibechemy/LEARNINGS.md` treated as the implicit `core` scope so
// unmigrated projects keep working. `SHIPLOG.md` (historical ship narratives) is NOT a scope —
// it is never auto-projected. Every spawn's learnings pass through the size governor below:
// oldest bullets elide first and the projection says so honestly (the cap converts silent
// context bloat into visible curation pressure, same doctrine as StandardsStore.MAX_INJECTED).

/** Soft budget for the total learnings body projected into a single agent's brief (~6k tokens). */
export const MAX_PROJECTED_LEARNING_CHARS = 24_000

/** The always-on scope. Explicit selections are unioned with it; the legacy flat file maps to it. */
export const CORE_SCOPE = 'core'

/** The registry file inside learnings/ — the scope menu, not itself a scope. */
export const SCOPES_REGISTRY = 'SCOPES.md'

/** The pseudo-scope for ship narratives: note_learning(scope:'shiplog') routes to SHIPLOG.md
 *  (never projected). Kept out of every selection — it is not a file under learnings/. */
export const SHIPLOG_SCOPE = 'shiplog'

const SCOPE_SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

/** Validate a note_learning scope slug. Anything fishy falls back to core — a learning is
 *  never refused or lost because of how it was filed. 'shiplog' is the one reserved escape. */
export function toLearningScope(input?: string | null): string {
  const s = (input ?? '').trim().toLowerCase()
  if (s === SHIPLOG_SCOPE) return SHIPLOG_SCOPE
  return SCOPE_SLUG.test(s) ? s : CORE_SCOPE
}

/**
 * Whether an explicit scope request can actually be honored. Omitting the scope is fine (core by
 * design); asking for something we cannot file under is NOT — `toLearningScope` would quietly
 * hand back core, and a misfiled learning is invisible until someone reads the wrong file. The
 * caller must be told (see ControlPlane.noteLearning).
 */
export function isRoutableScope(input?: string | null): boolean {
  if (input == null) return true
  const s = input.trim().toLowerCase()
  if (s === '') return true
  return s === CORE_SCOPE || s === SHIPLOG_SCOPE || SCOPE_SLUG.test(s)
}

const LEADING_DATE = /^\s*\d{4}-\d{2}-\d{2}\s*[—:-]\s*/

/**
 * Strip repeated leading dates before appendLearning adds its own. Older callers can supply more
 * than one date prefix.
 */
export function stripLeadingDate(text: string): string {
  let s = text
  while (LEADING_DATE.test(s)) s = s.replace(LEADING_DATE, '')
  return s
}

/** A dated learning bullet. `date` is '' for undated lines (they elide first under budget). */
export interface LearningBullet {
  date: string
  /** The bullet's original text — the full line(s), verbatim. */
  text: string
}

export interface ScopedBullets {
  slug: string
  bullets: LearningBullet[]
}

// A dated bullet starts with an ISO date followed by a dash or colon. Sort on the first date and
// keep the original line intact, including repeated dates in older entries.
const BULLET = /^-\s+(\d{4}-\d{2}-\d{2})\s*[—:-]/
const PLAIN_BULLET = /^-\s+/

/**
 * Split a learnings markdown file into bullets. Preamble (title/description before the first
 * bullet) is dropped — the projection renders its own section headers. Lines after the first
 * bullet that don't start one ride with the preceding bullet (continuation), so eliding a
 * bullet elides its continuation too and moved bullets stay byte-verbatim.
 */
export function parseLearningBullets(content: string): LearningBullet[] {
  const bullets: LearningBullet[] = []
  for (const line of content.split('\n')) {
    const dated = BULLET.exec(line)
    if (dated) {
      bullets.push({ date: dated[1], text: line })
    } else if (bullets.length === 0) {
      continue // preamble — skipped
    } else if (PLAIN_BULLET.test(line)) {
      bullets.push({ date: '', text: line }) // undated bullet: sorts oldest, elides first
    } else if (line.trim().length > 0) {
      bullets[bullets.length - 1].text += `\n${line}` // continuation of the previous bullet
    }
  }
  return bullets
}

/**
 * Resolve which scopes a spawn receives. `requested == null` = the DEFAULT: every available
 * durable scope within the projection budget. An explicit list NARROWS: `['x']` = core+x, `[]` = no learnings at
 * all. Unknown slugs are ignored fail-soft — a spawn is never refused over context.
 * The result preserves `available`'s canonical order (core first, then alphabetical).
 */
export function resolveScopeSelection(available: string[], requested?: string[] | null): string[] {
  if (requested == null) return [...available]
  if (requested.length === 0) return []
  const avail = new Set(available)
  const picked = new Set<string>()
  if (avail.has(CORE_SCOPE)) picked.add(CORE_SCOPE)
  for (const r of requested) if (avail.has(r)) picked.add(r)
  return available.filter((s) => picked.has(s))
}

/** Render selected scopes as the markdown body of the learnings section (no section header —
 *  buildBrief owns that). Multiple scopes get `### <slug>` subheadings; a single scope renders bare. */
export function renderScopedLearnings(scopes: ScopedBullets[]): string {
  const nonEmpty = scopes.filter((s) => s.bullets.length > 0)
  const labeled = nonEmpty.length > 1
  return nonEmpty
    .map((s) => {
      const body = s.bullets.map((b) => b.text).join('\n')
      return labeled ? `### ${s.slug}\n${body}` : body
    })
    .join('\n\n')
}

/**
 * The size governor. If the rendered body exceeds `budget`, elide OLDEST bullets first (by date,
 * stable within a date) ACROSS all selected scopes, returning what remains plus how many were
 * elided so the projection can print an honest marker with a pointer to the full files.
 * Monotone by construction (removing a bullet never grows the render), so the cut point is
 * found by binary search instead of re-rendering per removal.
 */
export function applyLearningBudget(
  scopes: ScopedBullets[],
  budget: number = MAX_PROJECTED_LEARNING_CHARS
): { scopes: ScopedBullets[]; elided: number } {
  const total = scopes.reduce((n, s) => n + s.bullets.length, 0)
  if (total === 0 || renderScopedLearnings(scopes).length <= budget) return { scopes, elided: 0 }

  // Flatten with stable identity, oldest first (date '' sorts before any real date).
  const flat: { date: string; ord: number }[] = []
  let ord = 0
  for (const s of scopes) for (const b of s.bullets) flat.push({ date: b.date, ord: ord++ })
  flat.sort((a, b) => (a.date === b.date ? a.ord - b.ord : a.date < b.date ? -1 : 1))
  const removalOrder = flat.map((f) => f.ord) // removalOrder[k] = stable index of the (k+1)-th bullet to elide

  const keptAfter = (removals: number): ScopedBullets[] => {
    const removed = new Set(removalOrder.slice(0, removals))
    let i = 0
    return scopes.map((s) => ({
      slug: s.slug,
      bullets: s.bullets.filter(() => !removed.has(i++))
    }))
  }

  // Smallest k in [0, total] such that render(keptAfter(k)) fits. k=total always fits (empty body).
  let lo = 0
  let hi = total
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (renderScopedLearnings(keptAfter(mid)).length <= budget) hi = mid
    else lo = mid + 1
  }
  return { scopes: keptAfter(lo), elided: lo }
}
