import { join, basename } from 'node:path'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { MemoryStore } from '../memory/MemoryStore'
import {
  nativeFileName,
  mergeManagedBlock,
  stripManagedBlock,
  importedNativeFiles,
  pointerStubBody,
  buildBrief,
  type LearningsBrief
} from '../memory/projection'
import { resolveScopeSelection, applyLearningBudget, renderScopedLearnings } from '../memory/scopes'
import type { StandardsStore } from '../standards/StandardsStore'
import { ensureExcluded } from '../git/localExclude'
import { pinContextLine, pinSettingKey } from '@shared/pin'

interface SettingsReader {
  get(key: string): string | null
}

// Directories that are always Vibechemy's own — never the project's app code — kept out
// of git so an agent's `git add -A` can't sweep them into the repo's history:
//   .vibechemy/  — the per-project memory store we read/seed
//   .playwright-mcp/   — browser-MCP console/screenshot logs written into the cwd
// These are DIRECTORY patterns, which are app-owned in every folder and every worktree, so a
// single shared info/exclude entry is always correct. We deliberately do NOT exclude the native
// context files (CLAUDE.md / AGENTS.md / GEMINI.md): they are either the user's own (must stay
// tracked) or a harmless Vibechemy-projected file, and a bare filename in the worktree-shared exclude
// is anchorless — it would wrongly suppress a user's same-named file across the main repo and
// every sibling worktree (and every per-package one in a monorepo). (The Vibechemy-created node_modules
// symlink is excluded separately at link time — see worktree.ts:linkNodeModules.)
const ALWAYS_EXCLUDE = ['.vibechemy/', '.playwright-mcp/']

/**
 * Shared Project Memory projection. Memory + learnings are read from `projectRoot`; the
 * managed block is written into `spawnCwd` (which equals projectRoot for a normal spawn, or
 * the agent's git worktree when isolated). Project-scoped spawns only; shells/no-context CLIs skip.
 */
export class ContextProvider {
  constructor(
    private memory: MemoryStore = new MemoryStore(),
    // The curated coding-standards layer — injected into every worker's brief (optional so the
    // existing file-only ContextProvider tests keep working without a DB).
    private standards?: StandardsStore,
    private settings?: SettingsReader
  ) {}

  async prepare(
    command: string,
    projectRoot: string,
    projectId: string | null,
    spawnCwd: string = projectRoot,
    opts: { contextScopes?: string[] } = {}
  ): Promise<void> {
    if (!projectId) return
    const file = nativeFileName(command)
    if (!file) return
    if (!existsSync(spawnCwd)) return

    const global = this.memory.readGlobal()
    const project = this.memory.readProject(projectRoot)
    const pin = pinContextLine(this.settings?.get(pinSettingKey(projectId)))
    // The curated coding standards (globals + this project's), rule-first — injected so every
    // worker, on every model, writes code the same way. Empty when there's no standards store/rules.
    const standards = this.standards?.renderForProject(projectId) ?? ''
    // Scoped learnings: resolve the selection (undefined = ALL durable scopes — the amended
    // default; an explicit list narrows), then pass through the size governor. The full scope
    // menu rides along with absolute paths so the agent self-serves anything elided or narrowed
    // away — paths point at the ORIGIN root, readable from inside an isolated worktree.
    const available = this.memory.listLearningScopes(projectRoot)
    const selected = resolveScopeSelection(
      available.map((s) => s.slug),
      opts.contextScopes
    )
    const scoped = this.memory.readLearningsScoped(projectRoot, selected)
    const { scopes: kept, elided } = applyLearningBudget(scoped)
    const learningsDir = join(projectRoot, '.vibechemy', 'learnings')
    const learnings: LearningsBrief = {
      body: renderScopedLearnings(kept),
      elided,
      fullPath: existsSync(learningsDir) ? learningsDir : join(projectRoot, '.vibechemy'),
      menu: available
    }
    const seededFrom = /Seeded from your existing (\S+?\.md)\b/i.exec(project)?.[1]
    const includeProject = !seededFrom || seededFrom.toLowerCase() !== file.toLowerCase()
    const body = buildBrief({
      projectName: basename(projectRoot) || 'project',
      pin,
      global,
      project,
      learnings,
      standards,
      includeProject
    })

    this.writeProjection(spawnCwd, file, body)

    // Keep our own non-code artifacts out of the repo so `git add -A` can't sweep them into
    // history (or on to production). Directory-only — see ALWAYS_EXCLUDE for why we never
    // exclude the native context file itself.
    await ensureExcluded(spawnCwd, ALWAYS_EXCLUDE)
  }

  /**
   * When CLAUDE.md imports AGENTS.md, Claude reads both. Put the full projection in the imported
   * file and a pointer in the importer so Claude loads it once and other agents can read it
   * directly. If the import is removed, the next spawn restores the full block in the CLI’s own
   * file.
   */
  private writeProjection(dir: string, file: string, body: string): void {
    const write = (name: string, content: string): void => {
      const path = join(dir, name)
      const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
      const merged = mergeManagedBlock(existing, content)
      if (merged !== existing) writeFileSync(path, merged)
    }
    const readOutside = (path: string): string =>
      existsSync(path) ? stripManagedBlock(readFileSync(path, 'utf8')) : ''

    // Imports are read from the human-authored content only (our own block never counts).
    const canonical = importedNativeFiles(readOutside(join(dir, file))).find((name) => {
      if (name === file) return false
      if (!existsSync(join(dir, name))) return false // dangling import — nothing would load it
      // Cycle guard: if the sibling imports us back, redirecting would just flip-flop.
      return !importedNativeFiles(readOutside(join(dir, name))).includes(file)
    })

    if (!canonical) {
      write(file, body)
      return
    }
    write(canonical, body)
    write(file, pointerStubBody(canonical))
  }
}
