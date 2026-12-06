import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ControlPlane } from '../control/ControlPlane'
import { ProjectStore } from '../projects/ProjectStore'
import type { MergeService } from '../git/MergeService'
import { SessionManager } from './SessionManager'
import * as tmux from './tmux'
import type { ContextProvider } from '../context/ContextProvider'

// Needs tmux retained panes.
describe.skipIf(process.platform === 'win32')('retained dead panes', () => {
  it.each(['exit', 'reconcile', 'control', 'unattached'] as const)(
    'removes a retained dead pane from the running roster via %s',
    async (route) => {
      const db = openDatabase(':memory:')
      const manager = new SessionManager(
        db,
        PresetRegistry.from([
          {
            id: 'fixture',
            name: 'Fixture',
            command: 'sh',
            args: ['-c', 'read line; printf "finished\\n"; exit 7'],
            env: {}
          }
        ]),
        tmux,
        { prepare: async () => {} } as unknown as ContextProvider
      )
      manager.startupOverrides = { durationMs: 0 }
      const row = await manager.spawn('fixture', tmpdir(), null)
      try {
        execFileSync('tmux', ['-L', tmux.tmuxSocket(), 'set-option', '-t', row.tmuxName, 'remain-on-exit', 'on'])
        await tmux.sendKeys(row.tmuxName, 'finish')
        expect(await tmux.hasSession(row.tmuxName)).toBe(true)
        expect(await tmux.isPaneLive(row.tmuxName)).toBe(false)
        if (route === 'unattached') await tmux.killSession(row.tmuxName)
        if (route === 'control' || route === 'unattached') {
          const cp = new ControlPlane(manager, {} as MergeService, new ProjectStore(db), () => {})
          expect(await cp.listWorkers()).toEqual([])
        } else if (route === 'exit') await manager.markExitedIfGone(row.id, { exitCode: 7, output: 'finished' })
        else await manager.reconcile()
        expect(manager.list()).toEqual([])
        expect(manager.rowById(row.id)?.status).toBe('exited')
      } finally {
        if (await tmux.hasSession(row.tmuxName)) await tmux.killSession(row.tmuxName)
        db.close()
      }
    }
  )
})
