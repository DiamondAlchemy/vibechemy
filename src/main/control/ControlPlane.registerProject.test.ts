import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { PresetRegistry } from '../presets/PresetRegistry'
import { SessionManager } from '../sessions/SessionManager'
import { PtyBridge } from '../sessions/PtyBridge'
import { MergeService } from '../git/MergeService'
import { ProjectStore } from '../projects/ProjectStore'
import { ControlPlane } from './ControlPlane'

const roots: string[] = []
/** Remove every folder even when one refuses (a held file on Windows), retrying as the repo's
 *  Windows-green tests do, then fail loudly so a leftover folder is never silent. */
afterEach(() => {
  const left: string[] = []
  for (const dir of roots.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    } catch {
      left.push(dir)
    }
  }
  if (left.length) throw new Error(`Test folders left behind: ${left.join(', ')}`)
})

function fixture(): {
  cp: ControlPlane
  projects: ProjectStore
  notifyProjects: ReturnType<typeof vi.fn>
  dir: string
} {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cp-register-'))
  roots.push(dir)
  // In memory: the folder holds only plain files, so Windows can always remove it.
  const db = openDatabase(':memory:')
  const sessions = new SessionManager(db, PresetRegistry.from([]))
  const merge = new MergeService(
    sessions,
    new PtyBridge(
      () => {},
      () => {}
    )
  )
  const projects = new ProjectStore(db)
  const cp = new ControlPlane(sessions, merge, projects, () => {})
  const notifyProjects = vi.fn()
  cp.installProjectsNotifier(notifyProjects)
  mkdirSync(join(dir, 'repo'))
  writeFileSync(join(dir, 'notes.txt'), 'x')
  return { cp, projects, notifyProjects, dir }
}

describe('ControlPlane.registerProject (register_project)', () => {
  it('registers an existing folder on this machine and tells the window once', () => {
    const { cp, projects, notifyProjects, dir } = fixture()
    const result = cp.registerProject({ name: 'Repo', path: join(dir, 'repo') })
    // Stored as the OS's canonical path: on macOS a temp folder under /var is /private/var.
    const canonical = realpathSync.native(join(dir, 'repo'))
    expect(result).toEqual({ id: expect.any(String), name: 'Repo', rootPath: canonical, existing: false })
    expect(cp.listProjects()).toEqual([{ id: result.id, name: 'Repo', rootPath: canonical }])
    expect(projects.listProjects()).toHaveLength(1)
    expect(notifyProjects).toHaveBeenCalledTimes(1)
  })

  it('returns the registered project for the same folder, creating nothing and sending no notification', () => {
    const { cp, notifyProjects, dir } = fixture()
    const first = cp.registerProject({ name: 'Repo', path: join(dir, 'repo') })
    const again = cp.registerProject({ name: 'Renamed', path: `${join(dir, 'repo')}/` })
    expect(again).toEqual({ ...first, existing: true })
    expect(cp.listProjects()).toHaveLength(1)
    expect(notifyProjects).toHaveBeenCalledTimes(1)
  })

  it('refuses each bad input with a plain message naming what was wrong, creating nothing', () => {
    const { cp, notifyProjects, dir } = fixture()
    const cases: [{ name: string; path: string }, string][] = [
      [{ name: '  ', path: join(dir, 'repo') }, 'register_project: Project name is empty.'],
      [
        { name: 'n'.repeat(81), path: join(dir, 'repo') },
        'register_project: Project name is 81 characters; the limit is 80.'
      ],
      [{ name: 'Repo', path: '' }, 'register_project: A folder path is required.'],
      [
        { name: 'Repo', path: 'relative/repo' },
        'register_project: Not an absolute path on this machine: relative/repo'
      ],
      [{ name: 'Repo', path: join(dir, 'gone') }, `register_project: Folder not found: ${join(dir, 'gone')}`],
      [{ name: 'Repo', path: join(dir, 'notes.txt') }, `register_project: Not a folder: ${join(dir, 'notes.txt')}`]
    ]
    for (const [input, message] of cases) expect(() => cp.registerProject(input)).toThrow(message)
    expect(cp.listProjects()).toEqual([])
    expect(notifyProjects).not.toHaveBeenCalled()
  })

  // Boot installs the notifier; without it registration still works and stays quiet.
  it('registers without a notifier installed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-cp-register-'))
    roots.push(dir)
    const db = openDatabase(':memory:')
    const sessions = new SessionManager(db, PresetRegistry.from([]))
    const cp = new ControlPlane(sessions, {} as MergeService, new ProjectStore(db), () => {})
    expect(cp.registerProject({ name: 'Quiet', path: dir })).toMatchObject({ name: 'Quiet', existing: false })
    expect(cp.listProjects()).toHaveLength(1)
  })

  it('never creates the folder it was asked about', () => {
    const { cp, dir } = fixture()
    expect(() => cp.registerProject({ name: 'Repo', path: join(dir, 'gone', 'deeper') })).toThrow('Folder not found')
    expect(() => cp.registerProject({ name: 'Repo', path: join(dir, 'gone') })).toThrow('Folder not found')
    expect(existsSync(join(dir, 'gone'))).toBe(false)
  })
})

// The folders boot installs (home and the app's data folder) are refused, as is the real
// home when nothing was installed.
describe('ControlPlane.registerProject refuses folders that collide with Vibechemy', () => {
  it('refuses the installed home, its runtime folder and worktrees, and the data folder', () => {
    const { cp, notifyProjects, dir } = fixture()
    const home = join(dir, 'home')
    const data = join(dir, 'data', 'vibechemy')
    const devData = join(dir, 'data', 'vibechemy-dev')
    mkdirSync(join(home, '.vibechemy', 'worktrees', 'w1'), { recursive: true })
    mkdirSync(join(data, 'logs'), { recursive: true })
    mkdirSync(devData, { recursive: true })
    cp.installReservedFolders({ homeDir: home, dataDirs: [data, devData] })
    const cases: [string, string][] = [
      ['~', 'register_project: This is the home folder'],
      ['~/.vibechemy', "register_project: This folder is inside Vibechemy's runtime folder"],
      ['~/.vibechemy/worktrees/w1', "register_project: This folder is inside Vibechemy's runtime folder"],
      [join(data, 'logs'), "register_project: This folder is inside Vibechemy's data folder"],
      [devData, "register_project: This folder is inside Vibechemy's data folder"]
    ]
    for (const [path, message] of cases) expect(() => cp.registerProject({ name: 'X', path })).toThrow(message)
    expect(cp.listProjects()).toEqual([])
    expect(notifyProjects).not.toHaveBeenCalled()
  })

  it('refuses the real home folder when boot installed nothing', () => {
    const { cp } = fixture()
    expect(() => cp.registerProject({ name: 'Home', path: '~' })).toThrow('register_project: This is the home folder')
    expect(cp.listProjects()).toEqual([])
  })
})

// spawn_worker associates a cwd with a registered project by folder identity
// (projectFolderKey), so a project registered as one spelling is found from another.
describe('spawn_worker finds the registered project for another spelling of its folder', () => {
  function spawnFixture(): {
    cp: ControlPlane
    dir: string
    repo: string
    spawn: ReturnType<typeof vi.fn>
    projects: ProjectStore
  } {
    const dir = mkdtempSync(join(tmpdir(), 'mc-cp-spawn-match-'))
    roots.push(dir)
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'sub'), { recursive: true })
    mkdirSync(join(dir, 'repo2'))
    const spawn = vi.fn(async (_presetId: string, cwd: string) => ({
      id: 'worker-1',
      branch: null,
      cwd,
      tmuxName: 'mc_worker_1'
    }))
    const sessions = {
      resolvePreset: () => ({ id: 'sleeper', name: 'Sleeper', command: 'sleep', args: [], env: {} }),
      spawn
    } as unknown as SessionManager
    let now = 1 // creation times in order, so "oldest" is deterministic
    const projects = new ProjectStore(openDatabase(':memory:'), () => now++)
    const cp = new ControlPlane(sessions, {} as MergeService, projects, () => {})
    return { cp, dir, repo, spawn, projects }
  }
  const projectIdOf = (spawn: ReturnType<typeof vi.fn>, call = 0): unknown => spawn.mock.calls[call][2]

  it('matches a trailing separator and a dot segment, but never a sibling or a subfolder', async () => {
    const { cp, dir, repo, spawn } = spawnFixture()
    const { id } = cp.registerProject({ name: 'Repo', path: repo })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: `${repo}/` })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: join(dir, '.', 'repo') + '/.' })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: join(dir, 'repo2') })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: join(repo, 'sub') })
    expect([0, 1, 2, 3].map((call) => projectIdOf(spawn, call))).toEqual([id, id, null, null])
  })

  it('finds the project from a link to its folder and from the cwd spelling of a canonical root (Y4)', async () => {
    const { cp, dir, repo, spawn } = spawnFixture()
    symlinkSync(repo, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    const { id } = cp.registerProject({ name: 'Repo', path: repo })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: join(dir, 'link') })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: repo })
    expect([projectIdOf(spawn, 0), projectIdOf(spawn, 1)]).toEqual([id, id])
  })

  // When the button left two spellings of one folder, both callers give the
  // matcher the path as the caller gave it, so they pick the same (oldest) row.
  it('register_project and spawn_worker pick the same row when the button left two spellings', async () => {
    const { cp, dir, repo, spawn, projects } = spawnFixture()
    const link = join(dir, 'link')
    symlinkSync(repo, link, process.platform === 'win32' ? 'junction' : 'dir')
    const older = projects.createProject('Through the link', link)
    projects.createProject('Canonical', realpathSync.native(repo))
    expect(cp.registerProject({ name: 'Again', path: link })).toMatchObject({ id: older.id, existing: true })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: link })
    expect(projectIdOf(spawn)).toBe(older.id)
  })

  // A cwd that does not exist fails with its usual error before any matching,
  // so a typo never pays a realpath on every stored row.
  it('a missing cwd fails with "folder does not exist" before any project matching', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-cp-spawn-match-'))
    roots.push(dir)
    const listProjects = vi.fn(() => [])
    const spawn = vi.fn()
    const sessions = {
      resolvePreset: () => ({ id: 'sleeper', name: 'Sleeper', command: 'sleep', args: [], env: {} }),
      spawn
    } as unknown as SessionManager
    const projects = { getProject: () => undefined, listProjects } as unknown as ProjectStore
    const cp = new ControlPlane(sessions, {} as MergeService, projects, () => {})
    const gone = join(dir, 'gone')
    await expect(cp.spawnWorker({ presetId: 'sleeper', cwd: gone })).rejects.toThrow(
      new Error(`spawn_worker: folder does not exist: ${gone}`)
    )
    expect(listProjects).not.toHaveBeenCalled()
    expect(spawn).not.toHaveBeenCalled()
  })

  // On POSIX a/link/.. is the link target's parent, not a.
  it.runIf(process.platform !== 'win32')('POSIX: a worker in a/link/.. joins project B, never project A', async () => {
    const { cp, dir, spawn } = spawnFixture()
    const root = realpathSync.native(dir)
    mkdirSync(join(root, 'a'))
    mkdirSync(join(root, 'b', 'sub'), { recursive: true })
    symlinkSync(join(root, 'b', 'sub'), join(root, 'a', 'link'), 'dir')
    const projectA = cp.registerProject({ name: 'A', path: join(root, 'a') })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: `${join(root, 'a', 'link')}/..` })
    expect(projectIdOf(spawn, 0)).toBeNull()
    const projectB = cp.registerProject({ name: 'B', path: join(root, 'b') })
    await cp.spawnWorker({ presetId: 'sleeper', cwd: `${join(root, 'a', 'link')}/..` })
    expect(projectIdOf(spawn, 1)).toBe(projectB.id)
    expect(projectB.id).not.toBe(projectA.id)
  })

  it.runIf(process.platform === 'win32')(
    'on Windows a folder registered with backslashes is found from lower case, forward slashes and a trailing slash',
    async () => {
      const { cp, repo, spawn } = spawnFixture()
      const { id, rootPath } = cp.registerProject({ name: 'Repo', path: repo })
      expect(rootPath).toBe(realpathSync.native(repo))
      await cp.spawnWorker({ presetId: 'sleeper', cwd: `${repo.toLowerCase().replace(/\\/g, '/')}/` })
      expect(projectIdOf(spawn)).toBe(id)
    }
  )

  it.runIf(process.platform !== 'win32')(
    'on POSIX a folder registered by the tool is found from the spelling the tool was given',
    async () => {
      const { cp, repo, spawn } = spawnFixture()
      const { id, rootPath } = cp.registerProject({ name: 'Repo', path: `${repo}/` })
      expect(rootPath).toBe(realpathSync.native(repo))
      await cp.spawnWorker({ presetId: 'sleeper', cwd: `${repo}/` })
      expect(projectIdOf(spawn)).toBe(id)
    }
  )
})
