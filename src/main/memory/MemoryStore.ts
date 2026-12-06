import { homedir } from 'node:os'
import { join, basename } from 'node:path'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { indexProject } from './indexer'
import {
  CORE_SCOPE,
  SCOPES_REGISTRY,
  SHIPLOG_SCOPE,
  parseLearningBullets,
  stripLeadingDate,
  toLearningScope,
  type ScopedBullets
} from './scopes'

const LEARNINGS_TEMPLATE = `# Shared learnings

_Agents append durable discoveries about this project here as short dated bullets. Every agent reads these on launch._
`

const SHIPLOG_TEMPLATE = `# Ship log

_Historical ship narratives — what shipped, when, and the story around it. It is NEVER projected into agent briefs._
`

const SCOPES_REGISTRY_TEMPLATE = `# Learning scopes

_One line per scope: \`- slug — what belongs here\`. note_learning files new bullets under a scope; spawns narrow their projected learnings via contextScopes (default: ALL scopes through the size governor; 'core' is always included in explicit selections). SHIPLOG.md is not a scope — it never projects._
`

const scopeTemplate = (slug: string): string => `# ${slug} learnings

_Agents append durable discoveries about **${slug}** here as short dated bullets. Projected into agents whose spawn selected this scope — or all scopes, the default._
`

const GLOBAL_TEMPLATE = `# Global context (shared with every agent, in every project)

Edit this file to tell all your AI agents who you are and how you work.

## Who I am
<!-- role, what you build -->

## My stack & tools
<!-- languages, frameworks, key services/agents, conventions -->

## How I like agents to work
<!-- coding style, do/don't, commit conventions -->
`

/** One learning scope as listed by MemoryStore.listLearningScopes — `path` is absolute so an
 *  agent in an isolated worktree can read the canonical file at the origin root on demand. */
export interface LearningScopeInfo {
  slug: string
  description: string | null
  path: string
}

/** Reads/creates the global brief (~/.vibechemy/GLOBAL.md) and per-project briefs
 *  (<root>/.vibechemy/MEMORY.md, auto-seeded from the repo on first use). The global
 *  dir is injectable for testing. */
export class MemoryStore {
  constructor(private globalDir: string = join(homedir(), '.vibechemy')) {}

  private get globalFile(): string {
    return join(this.globalDir, 'GLOBAL.md')
  }

  readGlobal(): string {
    if (!existsSync(this.globalFile)) {
      mkdirSync(this.globalDir, { recursive: true })
      writeFileSync(this.globalFile, GLOBAL_TEMPLATE)
    }
    return readFileSync(this.globalFile, 'utf8')
  }

  projectMemoryPath(projectRoot: string): string {
    return join(projectRoot, '.vibechemy', 'MEMORY.md')
  }

  readProject(projectRoot: string): string {
    const p = this.projectMemoryPath(projectRoot)
    if (!existsSync(p)) {
      mkdirSync(join(projectRoot, '.vibechemy'), { recursive: true })
      writeFileSync(p, indexProject(projectRoot))
    }
    const learnings = join(projectRoot, '.vibechemy', 'LEARNINGS.md')
    if (!existsSync(learnings)) writeFileSync(learnings, LEARNINGS_TEMPLATE)
    return readFileSync(p, 'utf8')
  }

  readLearnings(projectRoot: string): string {
    const p = join(projectRoot, '.vibechemy', 'LEARNINGS.md')
    return existsSync(p) ? readFileSync(p, 'utf8') : ''
  }

  /** Historical ship notes stay in the log and are excluded from projected agent briefs. */
  readShipLog(projectRoot: string): string {
    const p = join(projectRoot, '.vibechemy', 'SHIPLOG.md')
    return existsSync(p) ? readFileSync(p, 'utf8') : ''
  }

  /**
   * The learning scopes available in a project: one per `.vibechemy/learnings/<scope>.md`
   * file, plus the implicit `core` scope while the legacy flat LEARNINGS.md still carries
   * bullets (a migrated project's stub has none, so it silently drops out). Ordered core-first,
   * then alphabetical — the canonical order projections and menus use. Descriptions come from
   * the SCOPES.md registry when present.
   */
  listLearningScopes(projectRoot: string): LearningScopeInfo[] {
    const mcDir = join(projectRoot, '.vibechemy')
    const descriptions = this.readScopeRegistry(mcDir)
    const scopes: LearningScopeInfo[] = []
    const legacy = join(mcDir, 'LEARNINGS.md')
    const legacyBullets = existsSync(legacy) ? parseLearningBullets(readFileSync(legacy, 'utf8')).length : 0
    const dir = join(mcDir, 'learnings')
    const files = existsSync(dir)
      ? readdirSync(dir)
          .filter((f) => f.endsWith('.md') && f !== SCOPES_REGISTRY)
          .sort()
      : []
    const hasCoreFile = files.includes(`${CORE_SCOPE}.md`)
    if (legacyBullets > 0 || hasCoreFile) {
      // core's canonical path is the scope file once it exists; before migration it's the legacy file.
      scopes.push({
        slug: CORE_SCOPE,
        description: descriptions.get(CORE_SCOPE) ?? null,
        path: hasCoreFile ? join(dir, `${CORE_SCOPE}.md`) : legacy
      })
    }
    for (const f of files) {
      const slug = basename(f, '.md')
      if (slug === CORE_SCOPE) continue // already pushed above
      scopes.push({ slug, description: descriptions.get(slug) ?? null, path: join(dir, f) })
    }
    return scopes
  }

  /**
   * Read learning bullets for the given scopes (default: all available), in canonical order.
   * `core` merges the legacy flat file and learnings/core.md when both exist (mid-migration).
   * Scopes with no file return an empty bullet list — callers distinguish "empty" from "unknown"
   * via listLearningScopes.
   */
  readLearningsScoped(projectRoot: string, scopes?: string[]): ScopedBullets[] {
    const available = this.listLearningScopes(projectRoot)
    const selected = scopes ?? available.map((s) => s.slug)
    const bySlug = new Map(available.map((s) => [s.slug, s]))
    const out: ScopedBullets[] = []
    for (const slug of selected) {
      const info = bySlug.get(slug)
      if (!info) continue // unknown scope: fail-soft, contributes nothing
      let bullets = parseLearningBullets(readFileSync(info.path, 'utf8'))
      if (slug === CORE_SCOPE) {
        // Merge both core sources when a partial migration left bullets in the legacy file too.
        const legacy = join(projectRoot, '.vibechemy', 'LEARNINGS.md')
        if (info.path !== legacy && existsSync(legacy))
          bullets = [...parseLearningBullets(readFileSync(legacy, 'utf8')), ...bullets]
      }
      out.push({ slug, bullets })
    }
    return out
  }

  /** slug → description from the SCOPES.md registry (lines `- slug — description`). */
  private readScopeRegistry(mcDir: string): Map<string, string> {
    const descriptions = new Map<string, string>()
    const registry = join(mcDir, 'learnings', SCOPES_REGISTRY)
    if (!existsSync(registry)) return descriptions
    for (const line of readFileSync(registry, 'utf8').split('\n')) {
      const m = /^-\s*([a-z0-9][a-z0-9-]*)\s*[—:-]\s*(.+)$/.exec(line.trim())
      if (m) descriptions.set(m[1], m[2].trim())
    }
    return descriptions
  }

  /**
   * Append a durable learning as a dated bullet under a scope. Routing:
   *  - scope 'shiplog' → SHIPLOG.md (never projected)
   *  - a named scope → learnings/<scope>.md (auto-created, registered 'undescribed' in SCOPES.md)
   *  - 'core' (the default) → learnings/core.md when the scoped layout exists, else the legacy
   *    flat LEARNINGS.md so unmigrated projects behave exactly as before.
   * The text is single-lined and any leading date stripped (we prefix our own). Returns where
   * the bullet landed so the caller can say so honestly.
   */
  appendLearning(projectRoot: string, text: string, scope?: string | null): { slug: string; path: string } {
    const slug = toLearningScope(scope)
    const dir = join(projectRoot, '.vibechemy')
    mkdirSync(dir, { recursive: true })
    const day = new Date().toISOString().slice(0, 10)
    const line = `- ${day}: ${stripLeadingDate(text.trim().replace(/\s+/g, ' '))}\n`

    if (slug === SHIPLOG_SCOPE) {
      const p = join(dir, 'SHIPLOG.md')
      if (!existsSync(p)) writeFileSync(p, SHIPLOG_TEMPLATE)
      appendFileSync(p, line)
      return { slug, path: p }
    }

    const learningsDir = join(dir, 'learnings')
    if (slug !== CORE_SCOPE || existsSync(learningsDir)) {
      mkdirSync(learningsDir, { recursive: true })
      const p = join(learningsDir, `${slug}.md`)
      if (!existsSync(p)) writeFileSync(p, scopeTemplate(slug))
      this.registerScope(learningsDir, slug)
      appendFileSync(p, line)
      return { slug, path: p }
    }

    const p = join(dir, 'LEARNINGS.md')
    if (!existsSync(p)) writeFileSync(p, LEARNINGS_TEMPLATE)
    appendFileSync(p, line)
    return { slug, path: p }
  }

  /** Add `- slug — (undescribed — curate me)` to the SCOPES.md registry unless already listed. */
  private registerScope(learningsDir: string, slug: string): void {
    const registry = join(learningsDir, SCOPES_REGISTRY)
    if (!existsSync(registry)) writeFileSync(registry, SCOPES_REGISTRY_TEMPLATE)
    const content = readFileSync(registry, 'utf8')
    if (new RegExp(`^-\\s*${slug}\\s*[—:-]`, 'm').test(content)) return
    appendFileSync(registry, `- ${slug} — (undescribed — curate me)\n`)
  }
}
