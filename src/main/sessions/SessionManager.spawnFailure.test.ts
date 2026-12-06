import { describe, expect, it } from 'vitest'
import { tmpdir } from 'node:os'
import { openDatabase } from '../db/database'
import type { ContextProvider } from '../context/ContextProvider'
import { ActivityLog } from '../activity/ActivityLog'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ControlPlane } from '../control/ControlPlane'
import { ProjectStore } from '../projects/ProjectStore'
import type { MergeService } from '../git/MergeService'
import { SessionManager, type TmuxApi } from './SessionManager'

// ENXIO is the tmux diagnostic for an exhausted macOS PTY table.
const FORK_FAILED = 'create window failed: fork failed: Device not configured'
const HEADROOM = { ptySlotsUsed: 509, ptySlotsMax: 511, memoryPressure: 100 }

function rig(
  fail: boolean,
  failure = `Command failed: tmux new-session\n${FORK_FAILED}\n`
): { db: ReturnType<typeof openDatabase>; sessions: SessionManager; cp: ControlPlane } {
  const db = openDatabase(':memory:')
  const tmux = {
    isPaneLive: async () => true,
    capturePane: async () => '',
    hasSession: async () => false,
    killSession: async () => {},
    newDetachedSession: async () => {
      if (fail) throw new Error(failure)
    }
  } as unknown as TmuxApi
  const presets = PresetRegistry.from([{ id: 'shell', name: 'Shell', command: 'sh', args: [], env: {} }])
  const sessions = new SessionManager(
    db,
    presets,
    tmux,
    { prepare: async () => {} } as unknown as ContextProvider,
    undefined,
    undefined,
    new ActivityLog(db)
  )
  sessions.startupOverrides = { durationMs: 0 }
  sessions.headroom = async () => HEADROOM
  const cp = new ControlPlane(sessions, {} as MergeService, new ProjectStore(db), () => {})
  return { db, sessions, cp }
}

describe('spawn failures are persisted, classified and explained', () => {
  it('persists last_output for a non-startup failure and records a spawn_failed activity row', async () => {
    const { db, sessions } = rig(true)
    await expect(sessions.spawn('shell', tmpdir(), null)).rejects.toThrow(FORK_FAILED)
    const row = db.prepare('SELECT id, status, last_output FROM sessions').get() as {
      id: string
      status: string
      last_output: string | null
    }
    expect(row.status).toBe('failed')
    expect(row.last_output).toContain(FORK_FAILED)

    // Discard (kill) keeps 'failed' distinct from 'exited'.
    await sessions.kill(row.id)
    expect((db.prepare('SELECT status FROM sessions').get() as { status: string }).status).toBe('failed')

    const events = new ActivityLog(db).since(0).filter((e) => e.kind === 'spawn_failed')
    expect(events).toHaveLength(1)
    expect(events[0].meta).toMatchObject({ kind: 'pty-exhausted', headroom: HEADROOM, sessionId: row.id })
    expect(events[0].summary).toContain('pty table exhausted')
  })

  it('spawn_worker turns the raw tmux text into a classified message with headroom', async () => {
    const { cp } = rig(true)
    const err = await cp.spawnWorker({ presetId: 'shell', cwd: tmpdir() }).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    const message = (err as Error).message
    expect(message).toContain(FORK_FAILED) // raw text kept
    expect(message).toContain('pty table exhausted: 509 of 511 pseudo-terminals in use on this Mac')
    expect(message).toContain('pty 509/511, memory level 100/100')
  })

  it("keeps a launcher refusal in the host's own words in the activity log and in spawn_worker", async () => {
    // The Windows host's refusal as the app receives it, with the pty table near full (509 of 511):
    // the sentence must never become an unrecognised reason or a full pty table.
    const sentence =
      'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently'
    const { db, sessions, cp } = rig(true, sentence)
    await expect(sessions.spawn('shell', tmpdir(), null)).rejects.toThrow(sentence)
    const [event] = new ActivityLog(db).since(0).filter((e) => e.kind === 'spawn_failed')
    expect(event.summary).toBe(`Spawn of Shell failed: ${sentence}`)
    expect(event.meta).toMatchObject({ kind: 'launcher-refused', message: sentence })
    const err = await cp.spawnWorker({ presetId: 'shell', cwd: tmpdir() }).catch((e: Error) => e)
    expect((err as Error).message).toBe(sentence)
  })

  it('spawn_worker success carries a headroom object', async () => {
    const { cp } = rig(false)
    const info = await cp.spawnWorker({ presetId: 'shell', cwd: tmpdir() })
    expect(info).toMatchObject({ headroom: HEADROOM })
  })
})
