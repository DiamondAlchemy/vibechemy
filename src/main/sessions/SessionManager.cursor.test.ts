import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })))

describe('Cursor worktree trust', () => {
  it.each(['cursor-agent', '/fake/bin/cursor-agent'])(
    'trusts only Vibechemy-created worktrees for %s, including restored isolation',
    async (command) => {
      const root = mkdtempSync(join(tmpdir(), 'mc-cursor-trust-'))
      roots.push(root)
      const repo = join(root, 'repo')
      execFileSync('git', ['init', '-q', repo])
      execFileSync('git', ['-C', repo, 'config', 'user.email', 'fixture@example.invalid'])
      execFileSync('git', ['-C', repo, 'config', 'user.name', 'Fixture'])
      writeFileSync(join(repo, 'a.txt'), 'fixture')
      execFileSync('git', ['-C', repo, 'add', 'a.txt'])
      execFileSync('git', ['-C', repo, 'commit', '-qm', 'fixture'])
      const db = openDatabase(':memory:')
      const launch = vi.fn<(name: string, cwd: string, command: string) => Promise<void>>(async () => {})
      const tmux = {
        newDetachedSession: launch,
        hasSession: async () => true,
        isPaneLive: async () => true,
        capturePane: async () => ''
      } as unknown as TmuxApi
      const manager = new SessionManager(
        db,
        PresetRegistry.from([{ id: 'cursor', name: 'Cursor', command, args: [], env: {} }]),
        tmux,
        { prepare: async () => {} } as unknown as ContextProvider,
        undefined,
        join(root, 'worktrees')
      )
      manager.startupOverrides = { durationMs: 0 }
      try {
        const isolated = await manager.spawn('cursor', repo, 'fixture', { isolate: true })
        expect(isolated.cwd).not.toBe(repo)
        expect(launch.mock.calls[0][2]).toContain('--trust')
        await manager.spawn('cursor', isolated.cwd, 'fixture', {
          inheritIsolation: { branch: isolated.branch!, originRoot: repo }
        })
        expect(launch.mock.calls[1][2]).toContain('--trust')
        await manager.spawn('cursor', repo, 'fixture')
        expect(launch.mock.calls[2][2]).not.toContain('--trust')
      } finally {
        db.close()
      }
    }
  )
})
