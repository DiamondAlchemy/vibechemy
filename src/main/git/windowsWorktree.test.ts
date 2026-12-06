import { LAUNCHER_LINE_LIMIT, windowsArguments } from '@shared/launch/windowsLauncher'
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import type { ProjectStore } from '../projects/ProjectStore'
import type { SessionManager } from '../sessions/SessionManager'
import * as worktree from '../sessions/worktree'
import { WorktreeService } from './WorktreeService'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Windows worktree paths', () => {
  it('normalizes Git paths and compares native paths without case or separator differences', () => {
    expect(worktree.normalizeWorktreePath('C:/Work/./One/', 'win32')).toBe('C:\\Work\\One')
    expect(worktree.worktreePathKey('C:/Work/One', 'win32')).toBe(worktree.worktreePathKey('c:\\work\\one\\', 'win32'))
    expect(worktree.worktreePathKey('/Work/One', 'darwin')).not.toBe(worktree.worktreePathKey('/work/one', 'darwin'))
  })

  it('checks raw removal against directory boundaries and excludes the managed root itself', () => {
    const parent = 'C:\\WORK\\'
    expect(worktree.worktreeContains(parent, 'c:/work/one/', 'win32', true)).toBe(true)
    expect(worktree.worktreeContains(parent, 'c:/work', 'win32')).toBe(true)
    expect(worktree.worktreeContains(parent, 'c:/work', 'win32', true)).toBe(false)
    for (const outside of ['C:/workspace/one', 'C:/work/../other', 'D:/work/one']) {
      expect(worktree.worktreeContains(parent, outside, 'win32', true)).toBe(false)
    }
  })

  it('lists a live checkout as in use and refuses its removal even when forced', async () => {
    vi.spyOn(worktree, 'listWorktrees').mockResolvedValue([{ path: 'C:/Work/One', branch: 'vc/live' }])
    vi.spyOn(worktree, 'isWorktreeDirty').mockResolvedValue(false)
    const remove = vi.spyOn(worktree, 'removeWorktree').mockResolvedValue()
    const projects = { listProjects: () => [{ id: 'p1', name: 'Project', rootPath: 'C:\\Project' }] }
    const sessions = { list: () => [{ title: 'Worker', cwd: 'c:\\work\\ONE\\' }] }
    const service = new WorktreeService(projects as ProjectStore, sessions as SessionManager, 'win32')
    await expect(service.list()).resolves.toMatchObject([{ inUse: true, sessionTitle: 'Worker' }])
    await expect(service.remove('c:\\WORK\\one\\', { force: true })).resolves.toMatchObject({
      ok: false,
      message: expect.stringMatching(/in use/i)
    })
    expect(remove).not.toHaveBeenCalled()
  })
})

describe('pre-check process invocation', () => {
  type Runner = NonNullable<Parameters<typeof worktree.runInWorktree>[4]>
  const run = (): Mock<Runner> => vi.fn<Runner>().mockResolvedValue({ stdout: 'pass', stderr: '' })

  it('uses the hidden platform shell for configured strings and preserves tuple argument boundaries', async () => {
    const runner = run()
    await worktree.runInWorktree('C:/work', 'npm run check', 50, 'win32', runner)
    await worktree.runInWorktree('C:/work', ['npm', 'run', 'check', '--', 'a b'], 50, 'win32', runner)
    const opts = expect.objectContaining({ windowsHide: true, shell: true, cwd: 'C:/work', timeout: 50 })
    expect(runner).toHaveBeenNthCalledWith(1, 'npm run check', [], opts)
    expect(runner).toHaveBeenNthCalledWith(2, '"npm" "run" "check" "--" "a b"', [], opts)
  })

  it('refuses tuple characters that a Windows shim would expand', async () => {
    const runner = run()
    for (const arg of ['%TEMP%', 'delayed!', 'quoted"', '^caret']) {
      const result = await worktree.runInWorktree('C:/work', ['echo', arg], 50, 'win32', runner)
      expect(result.exitCode).not.toBe(0)
    }
    expect(runner).not.toHaveBeenCalled()
  })

  it('accepts the Windows launcher limit exactly and refuses one extra character before starting a process', async () => {
    const runner = run()
    const argument = 'x'.repeat(LAUNCHER_LINE_LIMIT - windowsArguments(['echo', '']).length - 2)
    const atLimit = await worktree.runInWorktree('C:/work', ['echo', argument], 50, 'win32', runner)
    expect(atLimit.exitCode).toBe(0)
    const over = await worktree.runInWorktree('C:/work', ['echo', argument + 'x'], 50, 'win32', runner)
    expect(over.exitCode).not.toBe(0)
    expect(over.output).toMatch(/too long/)
    expect(runner).toHaveBeenCalledOnce()
  })

  it('keeps the POSIX shell for recipes and direct argv for vetted checks', async () => {
    const runner = run()
    await worktree.runInWorktree('/work', 'npm run check', 50, 'darwin', runner)
    await worktree.runInWorktree('/work', ['npm', 'test', '--', 'a b'], 50, 'linux', runner)
    const opts = expect.objectContaining({ windowsHide: true, shell: false, cwd: '/work' })
    expect(runner).toHaveBeenNthCalledWith(1, 'sh', ['-c', 'npm run check'], opts)
    expect(runner).toHaveBeenNthCalledWith(2, 'npm', ['test', '--', 'a b'], opts)
  })
})
