import { afterEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ContextProvider } from '../context/ContextProvider'
import { codexOrchestratorPreset, opencodeOrchestratorPresets } from '../orchestrator/setup'
import { openDatabase, type DB } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'

const databases: DB[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))

function fixture(command: string): { manager: SessionManager; db: DB } {
  const db = openDatabase(':memory:')
  databases.push(db)
  const registry = PresetRegistry.from([
    { id: 'lead', name: 'Lead', command, args: ['-c', 'mcp-config', 'briefing'], env: {}, isOrchestrator: true }
  ])
  db.prepare(
    'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)'
  ).run('closed', 'lead', 'fixture-closed', tmpdir(), 'Lead', 'exited', 1, 1)
  return { manager: new SessionManager(db, registry), db }
}

it.each(['codex', 'opencode'])('restores the %s lead file references after reconciling a lost host', async (cli) => {
  const path = join(tmpdir(), 'fixture-token')
  const lead =
    cli === 'codex'
      ? codexOrchestratorPreset(path, 'http://localhost/mcp')
      : opencodeOrchestratorPresets(path, '/fixture/config')[0]
  const db = openDatabase(':memory:')
  databases.push(db)
  const api = {
    newDetachedSession: vi.fn<TmuxApi['newDetachedSession']>(async () => {}),
    isPaneLive: async () => true,
    capturePane: async () => '',
    releaseStartupOutput: async () => {},
    listLiveSessions: async () => ({ ok: true, live: [] })
  }
  function startApp(): SessionManager {
    const manager = new SessionManager(
      db,
      PresetRegistry.from([lead, { id: 'worker', name: 'Worker', command: cli, args: [], env: {} }]),
      api as unknown as TmuxApi,
      { prepare: async () => {} } as unknown as ContextProvider
    )
    manager.startupOverrides = { durationMs: 0 }
    return manager
  }
  const first = startApp()
  const row = await first.spawn(lead.id, tmpdir(), null)
  expect(api.newDetachedSession.mock.calls[0][4]).toEqual(lead.envFromFile)
  await first.spawn('worker', tmpdir(), null)
  expect(api.newDetachedSession.mock.calls[1][4]).toBeUndefined()
  const restarted = startApp()
  expect((await restarted.reconcile()).missing.map((r) => r.id)).toContain(row.id)
  expect(api.newDetachedSession).toHaveBeenCalledTimes(2)
  expect(await restarted.reopen(row.id)).toMatchObject({ ok: true })
  const reopened = api.newDetachedSession.mock.calls[2]
  expect(reopened[4]).toEqual(lead.envFromFile)
  expect(reopened[2]).not.toContain(path)
  if (cli === 'codex') expect(reopened[2]).toContain('codex resume')
  const replacement = restarted.list().find((r) => r.presetId === lead.id)!
  await restarted.reconcile()
  expect(await restarted.revive(replacement.id)).toMatchObject({ ok: true })
  expect(api.newDetachedSession.mock.calls[3][4]).toEqual(lead.envFromFile)
})

describe('orchestrator restoration concurrency', () => {
  it('shares the slot lock across historical rows and the revive/reopen entry points', async () => {
    const { manager, db } = fixture('codex')
    db.prepare(
      'INSERT INTO sessions (id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at) VALUES (?,?,?,?,?,?,?,?)'
    ).run('older', 'lead', 'fixture-older', tmpdir(), 'Lead', 'exited', 0, 0)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const spawn = vi.spyOn(manager, 'spawn').mockImplementation(async () => {
      await gate
      return {
        ...manager.rowById('closed')!,
        id: 'replacement',
        status: 'running',
        sandbox: { requested: 'full', applied: false }
      }
    })
    const pending = [manager.reopen('closed'), manager.reopen('older'), manager.revive('closed')]
    release()
    expect((await Promise.all(pending)).every((r) => r.ok && r.newId === 'replacement')).toBe(true)
    expect(spawn.mock.calls.length).toBe(1)
  })

  it.each(['codex', 'sleep'])('%s coalesces simultaneous reopen requests before spawning', async (command) => {
    const { manager } = fixture(command)
    let release!: () => void
    const gate = new Promise<void>((r) => {
      release = r
    })
    const spawn = vi.spyOn(manager, 'spawn').mockImplementation(async () => {
      await gate
      return {
        ...manager.rowById('closed')!,
        id: 'replacement',
        status: 'running',
        sandbox: { requested: 'full', applied: false }
      }
    })
    const first = manager.reopen('closed')
    const second = manager.reopen('closed')
    release()
    const results = await Promise.all([first, second])
    expect(spawn.mock.calls.length).toBe(1)
    expect(results[0]).toEqual(results[1])
    expect(results[0].ok).toBe(true)
    expect((await manager.reopen('closed')).ok).toBe(false)
    expect(spawn.mock.calls.length).toBe(1)
  })

  it('refuses a currently running orchestrator rather than opening another', async () => {
    const { manager, db } = fixture('codex')
    db.prepare('UPDATE sessions SET status=? WHERE id=?').run('running', 'closed')
    const spawn = vi.spyOn(manager, 'spawn').mockRejectedValue(new Error('must not spawn'))
    expect((await manager.reopen('closed')).ok).toBe(false)
    expect(spawn.mock.calls.length).toBe(0)
  })

  it('releases a failed attempt so reopening can be retried', async () => {
    const { manager } = fixture('codex')
    const spawn = vi
      .spyOn(manager, 'spawn')
      .mockRejectedValueOnce(new Error('fixture spawn failure'))
      .mockImplementation(async () => ({
        ...manager.rowById('closed')!,
        id: 'replacement',
        status: 'running',
        sandbox: { requested: 'full', applied: false }
      }))
    expect((await manager.reopen('closed')).ok).toBe(false)
    expect((await manager.reopen('closed')).ok).toBe(true)
    expect(spawn.mock.calls.length).toBe(2)
  })
})
