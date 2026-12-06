import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ControlPlane } from '../control/ControlPlane'
import { ProjectStore } from '../projects/ProjectStore'
import type { MergeService } from '../git/MergeService'
import { SessionManager } from './SessionManager'
import { hasSession, killSession } from './tmux'
import type { ContextProvider } from '../context/ContextProvider'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) await stop()
})

// Starts a POSIX shell inside tmux.
describe.skipIf(process.platform === 'win32')('spawn startup failures', () => {
  it.each(['session', 'control'] as const)(
    'rejects a real process that dies during startup via %s instead of returning a running worker',
    async (route) => {
      const root = mkdtempSync(join(tmpdir(), 'mc-startup-'))
      const db = openDatabase(':memory:')
      const manager = new SessionManager(
        db,
        PresetRegistry.from([
          {
            id: 'dies',
            name: 'Dies',
            command: 'sh',
            args: ['-c', 'printf "STARTUP FAILURE\\n"; sleep 0.6; exit 23'],
            env: {}
          }
        ]),
        undefined,
        { prepare: async () => {} } as unknown as ContextProvider
      )
      cleanup.push(async () => {
        for (const row of db.prepare('SELECT tmux_name FROM sessions').all() as { tmux_name: string }[])
          if (await hasSession(row.tmux_name)) await killSession(row.tmux_name)
        db.close()
        rmSync(root, { recursive: true, force: true })
      })
      const cp = new ControlPlane(manager, {} as MergeService, new ProjectStore(db), () => {})
      const result =
        route === 'session'
          ? manager.spawn('dies', root, null)
          : cp.spawnWorker({ presetId: 'dies', cwd: root })
      await expect(result).rejects.toThrow(/exited during startup/)
      expect(manager.list()).toEqual([])
      const row = db.prepare('SELECT status, last_output FROM sessions').get() as {
        status: string
        last_output: string
      }
      expect(row.status).toBe('failed')
      expect(row.last_output).toContain('STARTUP FAILURE')
    }
  )
})
