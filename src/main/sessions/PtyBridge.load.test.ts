// Exercise simultaneous viewer attachments with real tmux and PTYs. Replace context projection with
// a no-op to isolate attachment work.
import { expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync, existsSync, fstatSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { ContextProvider } from '../context/ContextProvider'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { SessionManager } from './SessionManager'
import { PresetRegistry } from '../presets/PresetRegistry'
import { PtyBridge } from './PtyBridge'
import * as tmux from './tmux'
import { sharedSubscription } from '../../renderer/src/sharedSubscription'
function fdCount(): number {
  let count = 0
  for (let fd = 0; fd < 2048; fd++) {
    try {
      fstatSync(fd)
      count++
    } catch {
      /* closed descriptor */
    }
  }
  return count
}
const delay = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

// Attaches real PTYs through tmux.
it.skipIf(process.platform === 'win32')('preserves live rosters and per-pane bytes across 24 real PTYs, detach/reattach and disposal', async () => {
  const root = mkdtempSync(join(tmpdir(), 'viewer-load-'))
  const db = openDatabase(':memory:')
  const manager = new SessionManager(
    db,
    PresetRegistry.from([{ id: 'worker', name: 'worker', command: 'sh', args: [], env: {} }]),
    tmux,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  manager.startupOverrides = { durationMs: 0 }
  let emit: ((value: { id: string; data: string }) => void) | undefined
  const subscribe = sharedSubscription<{ id: string; data: string }>((cb) => {
    emit = cb
    return () => {
      emit = undefined
    }
  })
  const bridge = new PtyBridge(
    (id, data) => emit?.({ id, data }),
    () => {}
  )
  const off: Array<() => void> = []
  const buffers = new Map<string, string>()
  const require = createRequire(import.meta.url)
  const native = require('node-pty/lib/utils').loadNativeModule('pty')
  const helper = join(require.resolve('node-pty/lib/unixTerminal'), '..', native.dir, 'spawn-helper')
  console.log(
    'PTY diagnostics',
    JSON.stringify({
      node: process.version,
      helper,
      mode: existsSync(helper) ? (statSync(helper).mode & 0o777).toString(8) : null,
      homeExists: existsSync(process.env.HOME ?? ''),
      socket: tmux.tmuxSocket(),
      fdsBelow2048: fdCount()
    })
  )
  try {
    const rows = await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        manager.spawn('worker', root, null, { argsOverride: ['-c', `printf 'REVIEW_PANE_${i}_END\n'; sleep 120`] })
      )
    )
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      buffers.set(r.id, '')
      off.push(
        subscribe((v) => {
          if (v.id === r.id) buffers.set(r.id, buffers.get(r.id)! + v.data)
        })
      )
      console.log('PTY attach index', i, 'fds', fdCount())
      bridge.attach(r.id, r.tmuxName, 80, 24)
    }
    const deadline = Date.now() + 9000
    while (Date.now() < deadline && rows.some((r, i) => !buffers.get(r.id)!.includes(`REVIEW_PANE_${i}_END`)))
      await delay(100)
    for (let i = 0; i < rows.length; i++) {
      expect(buffers.get(rows[i].id)).toContain(`REVIEW_PANE_${i}_END`)
      for (let j = 0; j < rows.length; j++)
        if (i !== j) expect(buffers.get(rows[i].id)).not.toContain(`REVIEW_PANE_${j}_END`)
    }
    for (let i = 0; i < 5; i++) expect(await manager.liveList()).toHaveLength(24)
    await Promise.all(rows.map((r) => bridge.detach(r.id)))
    console.log('PTY after detach fds', fdCount())
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]
      buffers.set(r.id, '')
      bridge.attach(r.id, r.tmuxName, 90, 25)
    }
    const redrawDeadline = Date.now() + 7000
    while (Date.now() < redrawDeadline && rows.some((r, i) => !buffers.get(r.id)!.includes(`REVIEW_PANE_${i}_END`)))
      await delay(100)
    expect(rows.every((r, i) => buffers.get(r.id)!.includes(`REVIEW_PANE_${i}_END`))).toBe(true)
    bridge.disposeAll()
    bridge.attach(rows[0].id, rows[0].tmuxName, 80, 24)
    await delay(200)
    expect(await manager.liveList()).toHaveLength(24)
    console.log(
      'Viewer resource measurements:',
      JSON.stringify({
        panes: 24,
        allMarkers: true,
        crossPaneMarkers: 0,
        scans: 6,
        liveAfterDispose: 24,
        socket: tmux.tmuxSocket(),
        fdsBelow2048: fdCount()
      })
    )
  } finally {
    bridge.disposeAll()
    for (const close of off) close()
    for (const r of db.prepare('SELECT id FROM sessions').all() as { id: string }[]) await manager.kill(r.id)
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 35_000)
