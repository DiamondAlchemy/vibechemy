import { describe, expect, it } from 'vitest'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function fixture(tmux: Partial<TmuxApi>): {
  db: ReturnType<typeof openDatabase>
  manager: SessionManager
  insert: (id: string) => void
} {
  const db = openDatabase(':memory:')
  const manager = new SessionManager(
    db,
    PresetRegistry.from([{ id: 'worker', name: 'Worker', command: 'fixture', args: [], env: {} }]),
    tmux as TmuxApi,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  manager.startupOverrides = { durationMs: 0 }
  const insert = (id: string): void => {
    db.prepare(
      'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run(id, 'worker', id, '/tmp', id, 'running', 1, 1)
  }
  return { db, manager, insert }
}

describe('roster reconciliation concurrency', () => {
  it('never resurrects a row closed while the liveness scan was in flight', async () => {
    const scan = deferred<string[]>()
    const { db, manager, insert } = fixture({
      listSessions: () => scan.promise,
      listLiveSessions: async () => ({ ok: true, live: await scan.promise }),
      hasSession: async () => true,
      killSession: async () => {}
    })
    insert('worker')
    const pending = manager.reconcile()
    await manager.kill('worker')
    scan.resolve(['worker'])
    await pending
    expect(manager.rowById('worker')?.status).toBe('exited')
    db.close()
  })

  it('does not mark a new row missing using an older tmux snapshot', async () => {
    const scan = deferred<string[]>()
    const { db, manager, insert } = fixture({
      listSessions: () => scan.promise,
      listLiveSessions: async () => ({ ok: true, live: await scan.promise })
    })
    const pending = manager.reconcile()
    insert('new-worker')
    scan.resolve([])
    await pending
    expect(manager.rowById('new-worker')?.status).toBe('running')
    db.close()
  })

  it('excludes a starting row until its process has passed the launch gate', async () => {
    const launch = deferred<void>()
    const { db, manager } = fixture({
      newDetachedSession: () => launch.promise,
      listLiveSessions: async () => ({ ok: true, live: [] }),
      listSessions: async () => [],
      capturePane: async () => '',
      isPaneLive: async () => true
    })
    const pending = manager.spawn('worker', '/tmp', null)
    await Promise.resolve()
    await Promise.resolve()
    expect(db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 1 })
    expect(await manager.liveList()).toEqual([])
    launch.resolve()
    const row = await pending
    expect(manager.rowById(row.id)?.status).toBe('running')
    db.close()
  })

  it('does not retain an unexpected-exit tail after an explicit close wins during capture', async () => {
    const capture = deferred<string>()
    const { db, manager, insert } = fixture({
      capturePane: () => capture.promise,
      isPaneLive: async () => false,
      hasSession: async () => true,
      killSession: async () => {}
    })
    insert('worker')
    const pending = manager.markExitedIfGone('worker', { exitCode: 1, output: 'tail' })
    await manager.kill('worker')
    capture.resolve('tail')
    expect(await pending).toBe(false)
    expect(manager.rowById('worker')?.lastOutput).toBeNull()
    db.close()
  })
})

it('does not refresh last_seen_at on repeated healthy census reads', async () => {
  const { db, manager, insert } = fixture({ listLiveSessions: async () => ({ ok: true, live: ['worker'] }) })
  insert('worker')
  for (let i = 0; i < 3; i++) await manager.liveList()
  expect(manager.rowById('worker')?.lastSeenAt).toBe(1)
  db.prepare('UPDATE sessions SET status=? WHERE id=?').run('detached', 'worker')
  await manager.reconcile()
  const changed = manager.rowById('worker')!.lastSeenAt
  expect(changed).toBeGreaterThan(1)
  await manager.reconcile()
  expect(manager.rowById('worker')?.lastSeenAt).toBe(changed)
  db.close()
})

it('does not overwrite an explicit close when a pending spawn later fails', async () => {
  let reject!: (error: Error) => void
  const launch = new Promise<void>((_, fail) => {
    reject = fail
  })
  const { db, manager } = fixture({
    newDetachedSession: () => launch,
    hasSession: async () => false,
    killSession: async () => {}
  })
  const pending = manager.spawn('worker', '/tmp', null)
  const failure = expect(pending).rejects.toThrow('late launch failure')
  await Promise.resolve()
  await Promise.resolve()
  const { id } = db.prepare('SELECT id FROM sessions').get() as { id: string }
  await manager.kill(id)
  const closed = manager.rowById(id)
  reject(new Error('late launch failure'))
  await failure
  expect(manager.rowById(id)).toEqual(closed)
  db.close()
})
