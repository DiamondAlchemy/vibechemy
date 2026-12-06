import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from './MemoryStore'

let projectRoot: string
let store: MemoryStore

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), 'mc-proj-'))
  store = new MemoryStore(mkdtempSync(join(tmpdir(), 'mc-global-')))
})

const seedLegacy = (bullets: string[]): void => {
  mkdirSync(join(projectRoot, '.vibechemy'), { recursive: true })
  writeFileSync(
    join(projectRoot, '.vibechemy', 'LEARNINGS.md'),
    ['# Shared learnings', '', '_Preamble._', '', ...bullets, ''].join('\n')
  )
}

describe('MemoryStore learning scopes', () => {
  it('treats the legacy flat file as the implicit core scope', () => {
    seedLegacy(['- 2026-06-02 — tmux socket rule'])
    const scopes = store.listLearningScopes(projectRoot)
    expect(scopes.map((s) => s.slug)).toEqual(['core'])
    expect(scopes[0].path).toBe(join(projectRoot, '.vibechemy', 'LEARNINGS.md'))
  })

  it('lists scope files core-first then alphabetical, with registry descriptions', () => {
    seedLegacy(['- 2026-06-02 — legacy bullet'])
    const dir = join(projectRoot, '.vibechemy', 'learnings')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'terminal.md'), '# terminal\n\n- 2026-07-01 — wheel table\n')
    writeFileSync(join(dir, 'renderer-ui.md'), '# ui\n\n- 2026-07-02 — dock modes\n')
    writeFileSync(
      join(dir, 'SCOPES.md'),
      '# Learning scopes\n\n- core — cross-cutting doctrine\n- terminal — tmux/xterm pane layer\n'
    )
    const scopes = store.listLearningScopes(projectRoot)
    expect(scopes.map((s) => s.slug)).toEqual(['core', 'renderer-ui', 'terminal'])
    expect(scopes.find((s) => s.slug === 'terminal')?.description).toBe('tmux/xterm pane layer')
    expect(scopes.find((s) => s.slug === 'renderer-ui')?.description).toBeNull()
  })

  it('a migrated project (stub legacy file) has NO core-from-legacy duplicate', () => {
    seedLegacy([]) // stub: header only, zero bullets
    const dir = join(projectRoot, '.vibechemy', 'learnings')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'core.md'), '# core\n\n- 2026-07-14 — doctrine\n')
    const scopes = store.listLearningScopes(projectRoot)
    expect(scopes.map((s) => s.slug)).toEqual(['core'])
    expect(scopes[0].path).toBe(join(dir, 'core.md'))
  })

  it('readLearningsScoped reads all scopes by default, a subset on request, core merged mid-migration', () => {
    seedLegacy(['- 2026-06-02 — legacy core bullet'])
    const dir = join(projectRoot, '.vibechemy', 'learnings')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'core.md'), '# core\n\n- 2026-07-10 — migrated core bullet\n')
    writeFileSync(join(dir, 'terminal.md'), '# terminal\n\n- 2026-07-01 — wheel table\n')

    const all = store.readLearningsScoped(projectRoot)
    expect(all.map((s) => s.slug)).toEqual(['core', 'terminal'])
    // core merges legacy + core.md while both carry bullets (partial-migration state)
    expect(all[0].bullets.map((b) => b.text)).toEqual([
      '- 2026-06-02 — legacy core bullet',
      '- 2026-07-10 — migrated core bullet'
    ])

    const onlyTerminal = store.readLearningsScoped(projectRoot, ['terminal'])
    expect(onlyTerminal.map((s) => s.slug)).toEqual(['terminal'])

    expect(store.readLearningsScoped(projectRoot, ['nope'])).toEqual([]) // unknown: fail-soft
    expect(store.readLearningsScoped(projectRoot, [])).toEqual([])
  })

  it('readShipLog returns the ship narratives file or empty', () => {
    expect(store.readShipLog(projectRoot)).toBe('')
    mkdirSync(join(projectRoot, '.vibechemy'), { recursive: true })
    writeFileSync(join(projectRoot, '.vibechemy', 'SHIPLOG.md'), '- 2026-07-04 — SHIPPED X\n')
    expect(store.readShipLog(projectRoot)).toContain('SHIPPED X')
  })

  it('does not list SCOPES.md as a scope', () => {
    const dir = join(projectRoot, '.vibechemy', 'learnings')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SCOPES.md'), '- terminal — pane layer\n')
    expect(store.listLearningScopes(projectRoot)).toEqual([])
  })
})

describe('MemoryStore.appendLearning scoped routing', () => {
  const day = new Date().toISOString().slice(0, 10)

  it('legacy project (no learnings/ dir): default scope appends to the flat LEARNINGS.md', () => {
    const r = store.appendLearning(projectRoot, 'glm provider is zai-coding-plan')
    expect(r.slug).toBe('core')
    expect(r.path).toBe(join(projectRoot, '.vibechemy', 'LEARNINGS.md'))
    expect(readFileSync(r.path, 'utf8')).toContain(`- ${day}: glm provider is zai-coding-plan`)
    expect(existsSync(join(projectRoot, '.vibechemy', 'learnings'))).toBe(false)
  })

  it('a named scope auto-creates the scope file and an undescribed SCOPES.md entry', () => {
    const r = store.appendLearning(projectRoot, 'wheel rides the app transcript', 'terminal')
    expect(r.path).toBe(join(projectRoot, '.vibechemy', 'learnings', 'terminal.md'))
    expect(readFileSync(r.path, 'utf8')).toContain(`- ${day}: wheel rides the app transcript`)
    const registry = readFileSync(join(projectRoot, '.vibechemy', 'learnings', 'SCOPES.md'), 'utf8')
    expect(registry).toContain('- terminal — (undescribed — curate me)')
    // a second append to the same scope does NOT duplicate the registry line
    store.appendLearning(projectRoot, 'click exits copy-mode', 'terminal')
    const again = readFileSync(join(projectRoot, '.vibechemy', 'learnings', 'SCOPES.md'), 'utf8')
    expect(again.split('terminal').length - 1).toBe(1)
    // …and the new scope is immediately listed
    expect(store.listLearningScopes(projectRoot).map((s) => s.slug)).toEqual(['terminal'])
  })

  it('core routes to learnings/core.md once the scoped layout exists', () => {
    store.appendLearning(projectRoot, 'scope file exists', 'terminal') // creates learnings/
    const r = store.appendLearning(projectRoot, 'doctrine')
    expect(r.path).toBe(join(projectRoot, '.vibechemy', 'learnings', 'core.md'))
    expect(existsSync(join(projectRoot, '.vibechemy', 'LEARNINGS.md'))).toBe(false)
  })

  it('strips leading (doubled) dates from the text before prefixing its own', () => {
    const r = store.appendLearning(projectRoot, '2026-07-14: 2026-07-14 — keep candidate worktrees', 'core')
    const content = readFileSync(r.path, 'utf8')
    expect(content).toContain(`- ${day}: keep candidate worktrees`)
    expect(content).not.toContain('2026-07-14: 2026-07-14')
  })

  it('an invalid scope slug falls back to core — the learning is never lost', () => {
    const r = store.appendLearning(projectRoot, 'important', 'Bogus Scope!')
    expect(r.slug).toBe('core')
    expect(readFileSync(r.path, 'utf8')).toContain('important')
  })

  it("scope 'shiplog' routes to SHIPLOG.md, which is never listed as a scope", () => {
    const r = store.appendLearning(projectRoot, 'SHIPPED the frobnicate', 'shiplog')
    expect(r.slug).toBe('shiplog')
    expect(r.path).toBe(join(projectRoot, '.vibechemy', 'SHIPLOG.md'))
    expect(store.readShipLog(projectRoot)).toContain('SHIPPED the frobnicate')
    expect(store.listLearningScopes(projectRoot)).toEqual([])
  })
})
