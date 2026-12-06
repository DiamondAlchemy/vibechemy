import { describe, it, expect } from 'vitest'
import {
  isRoutableScope,
  CORE_SCOPE,
  MAX_PROJECTED_LEARNING_CHARS,
  parseLearningBullets,
  resolveScopeSelection,
  renderScopedLearnings,
  applyLearningBudget
} from './scopes'

describe('parseLearningBullets', () => {
  it('parses dated bullets, drops preamble, and keeps lines verbatim', () => {
    const md = [
      '# Shared learnings',
      '',
      '_Agents append stuff here._',
      '- 2026-06-02 — **tmux socket** — every call must use `tmux -L vibechemy` (`tmux.ts`).',
      '- 2026-07-14: doubled date bullet follows',
      ''
    ].join('\n')
    const bullets = parseLearningBullets(md)
    expect(bullets).toHaveLength(2)
    expect(bullets[0].date).toBe('2026-06-02')
    expect(bullets[0].text).toContain('tmux -L vibechemy')
    expect(bullets[1].date).toBe('2026-07-14')
  })

  it('handles doubled dates, undated bullets, and continuation lines', () => {
    const md = [
      '- 2026-07-14: 2026-07-14 — keep a candidate worktree on disk.',
      '- an undated note',
      '  with a continuation line',
      '- 2026-06-02 — older'
    ].join('\n')
    const bullets = parseLearningBullets(md)
    expect(bullets.map((b) => b.date)).toEqual(['2026-07-14', '', '2026-06-02'])
    expect(bullets[1].text).toBe('- an undated note\n  with a continuation line')
  })

  it('returns [] for header-only files (templates, migration stubs)', () => {
    expect(parseLearningBullets('# Shared learnings\n\n_No bullets yet._\n')).toEqual([])
  })
})

describe('resolveScopeSelection', () => {
  const available = [CORE_SCOPE, 'renderer-ui', 'terminal']

  it('null/undefined selects every available scope (amended default)', () => {
    expect(resolveScopeSelection(available)).toEqual(available)
    expect(resolveScopeSelection(available, null)).toEqual(available)
  })

  it('an explicit empty list selects NOTHING (not even core)', () => {
    expect(resolveScopeSelection(available, [])).toEqual([])
  })

  it('an explicit list narrows but is always unioned with core, in canonical order', () => {
    expect(resolveScopeSelection(available, ['terminal'])).toEqual([CORE_SCOPE, 'terminal'])
  })

  it('ignores unknown slugs fail-soft', () => {
    expect(resolveScopeSelection(available, ['nope', 'terminal'])).toEqual([CORE_SCOPE, 'terminal'])
    expect(resolveScopeSelection(available, ['nope'])).toEqual([CORE_SCOPE])
  })

  it('works when core does not exist (fresh project)', () => {
    expect(resolveScopeSelection(['terminal'], ['terminal'])).toEqual(['terminal'])
  })
})

describe('renderScopedLearnings', () => {
  it('renders a single scope bare, multiple scopes with subheadings', () => {
    const one = [{ slug: 'core', bullets: [{ date: '2026-06-02', text: '- 2026-06-02 — a' }] }]
    expect(renderScopedLearnings(one)).toBe('- 2026-06-02 — a')
    const two = [
      { slug: 'core', bullets: [{ date: '2026-06-02', text: '- 2026-06-02 — a' }] },
      { slug: 'terminal', bullets: [{ date: '2026-07-01', text: '- 2026-07-01 — b' }] }
    ]
    expect(renderScopedLearnings(two)).toBe('### core\n- 2026-06-02 — a\n\n### terminal\n- 2026-07-01 — b')
  })

  it('skips empty scopes', () => {
    const scopes = [
      { slug: 'core', bullets: [] },
      { slug: 'terminal', bullets: [{ date: '2026-07-01', text: '- 2026-07-01 — b' }] }
    ]
    expect(renderScopedLearnings(scopes)).toBe('- 2026-07-01 — b')
  })
})

describe('applyLearningBudget', () => {
  const mk = (date: string, size: number): { date: string; text: string } => ({
    date,
    text: `- ${date} — ${'x'.repeat(size)}`
  })

  it('is a no-op when everything fits', () => {
    const scopes = [{ slug: 'core', bullets: [mk('2026-06-02', 50), mk('2026-07-01', 50)] }]
    const { scopes: kept, elided } = applyLearningBudget(scopes, 10_000)
    expect(elided).toBe(0)
    expect(kept[0].bullets).toHaveLength(2)
  })

  it('elides OLDEST bullets first across scopes until the render fits', () => {
    // ~300 chars per scope, 2 scopes + subheadings → budget forces roughly half away.
    const scopes = [
      { slug: 'core', bullets: [mk('2026-06-01', 290), mk('2026-07-01', 290)] },
      { slug: 'terminal', bullets: [mk('2026-06-15', 290), mk('2026-07-14', 290)] }
    ]
    const full = renderScopedLearnings(scopes).length
    const budget = Math.floor(full / 2)
    const { scopes: kept, elided } = applyLearningBudget(scopes, budget)
    expect(renderScopedLearnings(kept).length).toBeLessThanOrEqual(budget)
    expect(elided).toBeGreaterThan(0)
    const keptDates = kept.flatMap((s) => s.bullets.map((b) => b.date))
    // The two oldest dated entries must be evicted first.
    expect(keptDates).not.toContain('2026-06-01')
    expect(keptDates).toContain('2026-07-14')
    expect(kept.flatMap((s) => s.bullets)).toHaveLength(4 - elided)
  })

  it('elides EVERYTHING when even one bullet exceeds the budget, and reports the count', () => {
    const scopes = [{ slug: 'core', bullets: [mk('2026-06-01', 500)] }]
    const { scopes: kept, elided } = applyLearningBudget(scopes, 10)
    expect(elided).toBe(1)
    expect(renderScopedLearnings(kept)).toBe('')
  })

  it('undated bullets elide before dated ones', () => {
    const scopes = [
      {
        slug: 'core',
        bullets: [{ date: '', text: '- undated note ' + 'x'.repeat(200) }, mk('2026-06-01', 200)]
      }
    ]
    const full = renderScopedLearnings(scopes).length
    const { scopes: kept, elided } = applyLearningBudget(scopes, full - 100)
    expect(elided).toBe(1)
    expect(kept[0].bullets[0].date).toBe('2026-06-01')
  })

  it('honors the default budget constant', () => {
    expect(MAX_PROJECTED_LEARNING_CHARS).toBe(24_000)
  })
})

describe('isRoutableScope — an unroutable request must be reported, never downgraded', () => {
  it('accepts omitted/empty (core by design) and valid slugs incl. core/shiplog', () => {
    for (const v of [undefined, null, '', '  ', 'core', 'shiplog', 'ops', 'Ops', 'ledger-v2'])
      expect(isRoutableScope(v as string | null | undefined)).toBe(true)
  })
  it('rejects slugs we cannot file under (they used to become core silently)', () => {
    for (const v of ['my scope!', 'UI/Renderer', '-leading', 'x'.repeat(41), '../escape'])
      expect(isRoutableScope(v)).toBe(false)
  })
})
