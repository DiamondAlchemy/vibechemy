import { afterEach, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase, type DB } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'
import * as tmux from './tmux'

// Locale must not decide whether a live durable session survives reconciliation. An inherited
// TMUX variable also enables tmux's UTF-8 client mode, so clear it to exercise GUI-like launches.
afterEach(() => vi.unstubAllEnvs())

// Tests the environment of a tmux client.
describe.skipIf(process.platform === 'win32')('durable roster across client locales', () => {
  it.each(['C', 'C.UTF-8', undefined])(
    'reattaches live sessions and excludes retained dead panes with locale %s',
    async (locale) => {
      for (const key of ['LANG', 'LC_ALL', 'LC_CTYPE']) vi.stubEnv(key, locale)
      vi.stubEnv('TMUX', undefined)
      vi.stubEnv('TMUX_PANE', undefined)
      const root = mkdtempSync(join(tmpdir(), 'mc-locale-'))
      const file = join(root, 'sessions.sqlite')
      const registry = PresetRegistry.from([
        { id: 'live', name: 'Live', command: 'sleep', args: ['120'], env: {} },
        { id: 'finisher', name: 'Finisher', command: 'sh', args: ['-c', 'read line; exit 7'], env: {} }
      ])
      const context = { prepare: async () => {} } as unknown as ContextProvider
      const firstDb = openDatabase(file)
      let secondDb: DB | undefined
      const names: string[] = []
      try {
        const first = new SessionManager(firstDb, registry, tmux, context)
        first.startupOverrides = { durationMs: 0 }
        const live = await first.spawn('live', root, null)
        names.push(live.tmuxName)
        const dead = await first.spawn('finisher', root, null)
        names.push(dead.tmuxName)
        execFileSync('tmux', ['-L', tmux.tmuxSocket(), 'set-option', '-t', dead.tmuxName, 'remain-on-exit', 'on'])
        await tmux.sendKeys(dead.tmuxName, 'finish')
        expect(await tmux.hasSession(dead.tmuxName)).toBe(true)
        expect(await tmux.isPaneLive(dead.tmuxName)).toBe(false)
        firstDb.close()

        secondDb = openDatabase(file)
        const second = new SessionManager(secondDb, registry, tmux, context)
        const result = await second.reconcile()
        // The process stays alive even if a broken bulk parser incorrectly marks its DB row exited.
        expect(await tmux.isPaneLive(live.tmuxName)).toBe(true)
        expect(result.reattached.map((row) => row.id)).toEqual([live.id])
        expect(result.missing.map((row) => row.id)).toEqual([dead.id])
        expect(second.rowById(live.id)?.status).toBe('running')
        expect(second.rowById(dead.id)?.status).toBe('exited')
        expect((await second.liveList()).map((row) => row.id)).toEqual([live.id])
        const enriched = await second.liveListWithInputState()
        expect(enriched.map((row) => row.id)).toEqual([live.id])
        expect(enriched[0].input).toBeNull()
      } finally {
        for (const name of names) if (await tmux.hasSession(name)) await tmux.killSession(name)
        if (firstDb.open) firstDb.close()
        secondDb?.close()
        rmSync(root, { recursive: true, force: true })
      }
    }
  )
})
