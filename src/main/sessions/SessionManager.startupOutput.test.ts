import { expect, it } from 'vitest'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import type { ContextProvider } from '../context/ContextProvider'
import { SessionManager } from './SessionManager'
import * as tmux from './tmux'
import { tmpdir } from 'node:os'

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
