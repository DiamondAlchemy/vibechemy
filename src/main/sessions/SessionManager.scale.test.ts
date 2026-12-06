import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'

// Reconciliation reads session rows for every pane. A full-table scan per lookup makes the work
// quadratic as exited sessions accumulate. Count SQL statements to catch this independently of
// machine speed.

const EXITED_ROWS = 2000

function fixture(tmux: Partial<TmuxApi>): {
  db: ReturnType<typeof openDatabase>
  manager: SessionManager
  insert: (id: string, status: 'running' | 'exited', tmuxName?: string) => void
} {
  const db = openDatabase(':memory:')
  const manager = new SessionManager(
    db,
    PresetRegistry.from([{ id: 'worker', name: 'Worker', command: 'fixture', args: [], env: {} }]),
    tmux as TmuxApi,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  const insert = (id: string, status: 'running' | 'exited', tmuxName = id): void => {
    db.prepare(
      'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(id, 'worker', tmuxName, '/tmp', id, status, 1, 1)
  }
  return { db, manager, insert }
}

function seedProductionShapedRoster(insert: ReturnType<typeof fixture>['insert']): string[] {
  const running = ['mc_live_a', 'mc_live_b', 'mc_live_c']
  for (const name of running) insert(name, 'running')
  for (let i = 0; i < EXITED_ROWS; i++) insert(`dead-${i}`, 'exited', `mc_dead_${i}`)
  return running
}

/** Count SQL statement preparations — the honest unit of "how much database work did this do". */
function countPrepares(db: ReturnType<typeof openDatabase>): () => number {
  let n = 0
  const original = db.prepare.bind(db)
  ;(db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    n++
    return original(sql)
  }) as typeof db.prepare
  return () => n
}

describe('roster reconciliation at production scale', () => {
  it('costs a handful of statements for a 2,000-row roster, not thousands', async () => {
    const { db, manager, insert } = fixture({
      listLiveSessions: async () => ({ ok: true, live: ['mc_live_a', 'mc_live_b', 'mc_live_c'] })
    })
    const running = seedProductionShapedRoster(insert)
    const prepares = countPrepares(db)

    const result = await manager.reconcile()

    expect(result.ok).toBe(true)
    expect(result.reattached.map((r) => r.id).sort()).toEqual(running)
    expect(result.missing).toEqual([])
    // Three full reads (snapshot, fresh, after) plus one status write per live row. The quadratic
    // version needed one full scan per row per read — over 4,000 statements here.
    expect(prepares()).toBeLessThanOrEqual(3 + running.length + 2)
  })

  it('rowById is a point lookup, not a scan', () => {
    const { db, manager, insert } = fixture({})
    seedProductionShapedRoster(insert)
    const prepares = countPrepares(db)
    expect(manager.rowById('dead-1500')?.status).toBe('exited')
    expect(manager.rowById('missing')).toBeUndefined()
    expect(prepares()).toBe(2)
  })

  it('still self-heals a tombstoned row whose tmux session is alive, at scale', async () => {
    const { manager, insert } = fixture({ listLiveSessions: async () => ({ ok: true, live: ['mc_dead_7'] }) })
    seedProductionShapedRoster(insert)
    const result = await manager.reconcile()
    expect(result.reattached.map((r) => r.id)).toEqual(['dead-7'])
    expect(manager.rowById('dead-7')?.status).toBe('running')
    // and the genuinely dead live rows are tombstoned exactly as before
    expect(result.missing.map((r) => r.id).sort()).toEqual(['mc_live_a', 'mc_live_b', 'mc_live_c'])
  })

  it('concurrent liveList callers share a single census', async () => {
    let censuses = 0
    const { manager, insert } = fixture({
      listLiveSessions: async () => {
        censuses++
        await new Promise((r) => setTimeout(r, 5))
        return { ok: true, live: ['mc_live_a', 'mc_live_b', 'mc_live_c'] }
      }
    })
    seedProductionShapedRoster(insert)
    // The renderer and MCP roster clients can refresh on the same boot event. The burst should
    // share one tmux census and database snapshot.
    const results = await Promise.all(Array.from({ length: 25 }, () => manager.liveList()))
    expect(censuses).toBe(1)
    for (const r of results) expect(r.map((s) => s.id).sort()).toEqual(['mc_live_a', 'mc_live_b', 'mc_live_c'])
    // and a later call, after the burst, does its own census again
    await manager.liveList()
    expect(censuses).toBe(2)
  })

  it('a rejected census rejects every coalesced caller and does not stick', async () => {
    let fail = true
    const { manager, insert } = fixture({
      listLiveSessions: async () =>
        fail ? { ok: false, error: 'injected census exec failure' } : { ok: true, live: ['mc_live_a'] }
    })
    insert('mc_live_a', 'running')
    await expect(Promise.all([manager.liveList(), manager.liveList()])).rejects.toThrow('injected census exec failure')
    fail = false
    expect((await manager.liveList()).map((r) => r.id)).toEqual(['mc_live_a'])
  })

  it('every by-id read is a point lookup: get, kill, markExitedIfGone', async () => {
    const { db, manager, insert } = fixture({
      hasSession: async () => false,
      isPaneLive: async () => false,
      capturePane: async () => ''
    })
    seedProductionShapedRoster(insert)
    const prepares = countPrepares(db)
    expect(manager.get('dead-1200')?.status).toBe('exited')
    expect(prepares()).toBe(1)
    await manager.kill('does-not-exist')
    expect(prepares()).toBe(2)
    // an already-exited row is answered from its single point read, no scan and no tmux work
    expect(await manager.markExitedIfGone('dead-1200')).toBe(false)
    expect(prepares()).toBe(3)
  })

  it('listLeftovers stats a vanished worktree once per row, not once per poll', () => {
    const { db, manager } = fixture({})
    // Seed ended sessions whose worktrees are gone. Repeated polls should reuse the cached result.
    for (let i = 0; i < 300; i++) {
      db.prepare(
        'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at,branch) VALUES (?,?,?,?,?,?,?,?,?)'
      ).run(
        `left-${i}`,
        'worker',
        `mc_left_${i}`,
        `/nonexistent/mc-scale-test/${i}`,
        'x',
        'exited',
        1,
        1,
        `vc/left-${i}`
      )
    }
    expect(manager.listLeftovers()).toEqual([])
    const prepares = countPrepares(db)
    const t0 = performance.now()
    for (let i = 0; i < 50; i++) expect(manager.listLeftovers()).toEqual([])
    // 50 polls = 50 candidate reads and zero repeated stats; the wall-clock bound is generous on purpose
    expect(prepares()).toBe(50)
    expect(performance.now() - t0).toBeLessThan(1000)
  })
})
