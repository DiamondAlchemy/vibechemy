import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import type { ContextProvider } from '../context/ContextProvider'
import { SessionManager } from './SessionManager'
import * as tmux from './tmux'

const roots: string[] = []
afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function faultHarness(): { fault: (command: string) => void } {
  const root = mkdtempSync(join(tmpdir(), 'mc-census-'))
  roots.push(root)
  const real = execFileSync('which', ['tmux'], { encoding: 'utf8' }).trim()
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const flag = join(root, 'fault')
  writeFileSync(flag, '')
  // Fail only the selected probe. All other commands reach the isolated tmux server.
  writeFileSync(
    join(bin, 'tmux'),
    `#!/bin/sh\ncase "$2" in vibechemy-test-*) ;; *) exit 90;; esac\nread op < '${flag}'\nif [ "$3" = "$op" ]; then echo 'injected census exec failure' >&2; exit 1; fi\nexec '${real}' "$@"\n`,
    { mode: 0o700 }
  )
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
  return { fault: (command) => writeFileSync(flag, command) }
}

// The fault harness needs which and tmux.
it.skipIf(process.platform === 'win32')('preserves two live durable rows during a census exec failure and reports uncertainty', async () => {
  const { fault } = faultHarness()
  const db = openDatabase(':memory:')
  const manager = new SessionManager(
    db,
    PresetRegistry.from([{ id: 'sleeper', name: 'Sleeper', command: 'sleep', args: ['120'], env: {} }]),
    tmux,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  manager.startupOverrides = { durationMs: 0 }
  const names: string[] = []
  try {
    for (let i = 0; i < 2; i++) names.push((await manager.spawn('sleeper', tmpdir(), null)).tmuxName)
    fault('list-panes')
    const result = await manager.reconcile()
    for (const name of names) expect(await tmux.isPaneLive(name)).toBe(true)
    expect(result.missing).toEqual([])
    expect((db.prepare('SELECT status FROM sessions').all() as { status: string }[]).map((r) => r.status)).toEqual([
      'running',
      'running'
    ])
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('injected census exec failure') })
    await expect(manager.liveList()).rejects.toThrow('injected census exec failure')
    fault('')
    expect((await manager.reconcile()).reattached).toHaveLength(2)
  } finally {
    fault('')
    for (const name of names) await tmux.killSession(name)
    db.close()
  }
})

// The fault harness needs which and tmux.
it.skipIf(process.platform === 'win32').each(['isPaneLive', 'hasSession', 'listSessions'] as const)(
  '%s does not turn an exec failure into absence',
  async (probe) => {
    const { fault } = faultHarness()
    const command = { isPaneLive: 'display-message', hasSession: 'has-session', listSessions: 'list-sessions' }[probe]
    fault(command)
    await expect(tmux[probe]('mc_fixture')).rejects.toThrow('injected census exec failure')
  }
)

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32').each(['exited', 'failed'])('recovers a live durable process manually tombstoned as %s', async (status) => {
  const db = openDatabase(':memory:')
  const manager = new SessionManager(
    db,
    PresetRegistry.from([{ id: 'sleeper', name: 'Sleeper', command: 'sleep', args: ['120'], env: {} }]),
    tmux,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  manager.startupOverrides = { durationMs: 0 }
  const row = await manager.spawn('sleeper', tmpdir(), null)
  try {
    db.prepare('UPDATE sessions SET status=? WHERE id=?').run(status, row.id)
    expect(await tmux.isPaneLive(row.tmuxName)).toBe(true)
    const result = await manager.reconcile()
    expect(manager.rowById(row.id)?.status).toBe('running')
    expect(result.reattached).toMatchObject([{ id: row.id, status: 'running' }])
    expect((await manager.liveList()).map((r) => r.id)).toEqual([row.id])
    await tmux.killSession(row.tmuxName)
    db.prepare('UPDATE sessions SET status=? WHERE id=?').run('failed', row.id)
    expect((await manager.reconcile()).missing).toEqual([])
    expect(manager.rowById(row.id)?.status).toBe('failed')
  } finally {
    if (await tmux.hasSession(row.tmuxName)) await tmux.killSession(row.tmuxName)
    db.close()
  }
})
