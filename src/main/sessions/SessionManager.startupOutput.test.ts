import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PRODUCT_IDENTITY } from '@shared/product'
import { ActivityLog } from '../activity/ActivityLog'
import { ControlPlane } from '../control/ControlPlane'
import { openDatabase } from '../db/database'
import type { MergeService } from '../git/MergeService'
import { codexOrchestratorPreset } from '../orchestrator/setup'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ProjectStore } from '../projects/ProjectStore'
import type { ContextProvider } from '../context/ContextProvider'
import { SessionManager } from './SessionManager'
import * as tmux from './posixBackend'

// Starts a POSIX shell inside tmux.
it.skipIf(process.platform === 'win32').each([0, 0.05])(
  'retains the startup diagnostic when the command exits after %s seconds before the first poll',
  async (seconds) => {
    const db = openDatabase(':memory:')
    const manager = new SessionManager(
      db,
      PresetRegistry.from([
        {
          id: 'dies',
          name: 'Dies',
          command: 'sh',
          args: ['-c', `printf 'STARTUP FAILURE\\n'; sleep ${seconds}; exit 23`],
          env: {}
        }
      ]),
      {
        ...tmux,
        newDetachedSession: async (...args) => {
          await tmux.newDetachedSession(...args)
          // Hold readiness explicitly to exercise a delayed startup without relying on machine
          // timing.
          await new Promise((resolve) => setTimeout(resolve, 200))
        }
      },
      { prepare: async () => {} } as unknown as ContextProvider
    )
    try {
      const error = await manager.spawn('dies', tmpdir(), null).catch((e: Error) => e)
      const row = db.prepare('SELECT status, last_output FROM sessions').get() as {
        status: string
        last_output: string | null
      }
      expect(row.status).toBe('failed')
      expect(row.last_output ?? '').toContain('STARTUP FAILURE')
      expect(String(error)).toContain('STARTUP FAILURE')
    } finally {
      for (const { tmux_name: name } of db.prepare('SELECT tmux_name FROM sessions').all() as { tmux_name: string }[]) {
        if (await tmux.hasSession(name)) await tmux.killSession(name)
      }
      db.close()
    }
  }
)

it.skipIf(process.platform === 'win32')(
  'reports a missing lead token file to spawn_worker and the ledger',
  async () => {
    if (!/^vibechemy-test-/.test(tmux.tmuxSocket())) throw new Error('Private test tmux socket required')
    // Keep the refusal within one terminal line so we can assert its exact wording on every surface.
    const cwd = mkdtempSync('/tmp/mc-')
    const file = join(cwd, 'key')
    const db = openDatabase(':memory:')
    try {
      const lead = codexOrchestratorPreset(file, 'http://localhost/mcp')
      const manager = new SessionManager(
        db,
        PresetRegistry.from([{ ...lead, command: '/bin/sh', args: ['-c', 'exit 43'] }]),
        tmux,
        { prepare: async () => {} } as unknown as ContextProvider
      )
      const plane = new ControlPlane(manager, {} as MergeService, new ProjectStore(db), () => {})
      const message = `Cannot read a nonempty file for ${PRODUCT_IDENTITY.mcpTokenEnvName}: ${file}`
      await expect(plane.spawnWorker({ presetId: lead.id, cwd })).rejects.toMatchObject({ message })
      const row = db.prepare('SELECT id, status, last_output FROM sessions').get() as {
        id: string
        status: string
        last_output: string
      }
      expect(row.status).toBe('failed')
      expect(row.last_output).toContain(message)
      expect(new ActivityLog(db).since(0)).toContainEqual(
        expect.objectContaining({
          kind: 'spawn_failed',
          meta: expect.objectContaining({ sessionId: row.id, kind: 'env-from-file', message })
        })
      )
    } finally {
      for (const { tmux_name: name } of db.prepare('SELECT tmux_name FROM sessions').all() as { tmux_name: string }[]) {
        if (await tmux.hasSession(name)) await tmux.killSession(name)
      }
      db.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  }
)
