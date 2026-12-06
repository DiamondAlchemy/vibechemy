import { afterEach, describe, expect, it, vi } from 'vitest'
import { tmpdir } from 'node:os'
import { openDatabase, type DB } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager } from './SessionManager'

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
