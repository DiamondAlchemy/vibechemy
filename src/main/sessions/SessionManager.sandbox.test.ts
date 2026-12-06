import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import type { DB } from '../db/database'
import type { ContextProvider } from '../context/ContextProvider'
import type { ActivityLog } from '../activity/ActivityLog'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'

function fakeDb(): DB {
  return {
    prepare: () => ({
      all: () => [],
      run: () => ({ changes: 1 })
    })
  } as unknown as DB
}

describe('SessionManager sandbox launch resolution', () => {
  it('preserves preset YOLO by default while an explicit read-only request still wins', async () => {
    const commands: string[] = []
    const tmux = {
      isPaneLive: async () => true,
      capturePane: async () => '',
      newDetachedSession: async (_name: string, _cwd: string, command: string) => {
        commands.push(command)
      }
    } as unknown as TmuxApi
    const context = { prepare: async () => {} } as unknown as ContextProvider
    const activity = { record: () => {} } as unknown as ActivityLog
    const presets = PresetRegistry.from([
      { id: 'custom-kimi', name: 'Kimi', command: 'kimi', args: ['--yolo'], env: {} }
    ])
    const sessions = new SessionManager(fakeDb(), presets, tmux, context, undefined, undefined, activity)

    sessions.startupOverrides = { durationMs: 0 }

    const defaulted = await sessions.spawn('custom-kimi', tmpdir(), null)
    expect(commands[0]).toBe('kimi --yolo')
    expect(defaulted.sandbox).toEqual({ requested: 'full', applied: true })

    const readOnly = await sessions.spawn('custom-kimi', tmpdir(), null, { sandbox: 'read-only' })
    expect(commands[1]).toBe('kimi')
    expect(readOnly.sandbox).toEqual({
      requested: 'read-only',
      applied: false,
      note: 'kimi: read-only cannot be enforced; auto-approval flags were removed and the approval gate remains enabled'
    })
  })
})
