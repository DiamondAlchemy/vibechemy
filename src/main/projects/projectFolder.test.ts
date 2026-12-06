import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { openDatabase } from '../db/database'
import { ProjectStore } from './ProjectStore'
import type { Project } from '@shared/types'
import {
  findProjectByFolder,
  projectFolderKey,
  registerProjectFolder,
  resolveProjectFolder,
  type FolderProbe
} from './projectFolder'

/** A fake disk: `folders` exist as folders, `files` exist as files, everything else is missing.
 *  `canonical` maps a spelling to the path the OS would report for it (8.3 names, junctions, links). */
function disk(
  folders: string[],
  files: string[] = [],
  canonical: Record<string, string> = {}
): FolderProbe & { seen: string[] } {
  const seen: string[] = []
  const present = (path: string): boolean => folders.includes(path) || files.includes(path)
  return {
    seen,
    exists: (path) => {
      seen.push(path)
      return present(path)
    },
    isDirectory: (path) => folders.includes(path),
    realpath: (path) => {
      if (canonical[path]) return canonical[path]
      if (present(path)) return path
      throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${path}'`), { code: 'ENOENT' })
    }
  }
}

/** Remove every folder even when one refuses (a held file on Windows), retrying as the repo's
 *  Windows-green tests do, then fail loudly so a leftover folder is never silent. */
function removeAll(dirs: string[]): void {
  const left: string[] = []
  for (const dir of dirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    } catch {
      left.push(dir)
    }
  }
  if (left.length) throw new Error(`Test folders left behind: ${left.join(', ')}`)
}

const posixHome = '/home/fixture'
const winHome = 'C:\\Profiles\\fixture'

describe('resolveProjectFolder (the one check behind the New project button and register_project)', () => {
  describe('POSIX, as the button has always done it', () => {
    it('trims the path and expands ~ before checking the folder', () => {
      const probe = disk(['/home/fixture/work/repo'])
      expect(resolveProjectFolder('  ~/work/repo \n', { homeDir: posixHome, platform: 'darwin', probe })).toBe(
        '/home/fixture/work/repo'
      )
      expect(resolveProjectFolder('~', { homeDir: posixHome, platform: 'darwin', probe: disk([posixHome]) })).toBe(
        posixHome
      )
    })

    it('refuses a missing folder with the message the button has always shown', () => {
      expect(() =>
        resolveProjectFolder('/work/gone', { homeDir: posixHome, platform: 'darwin', probe: disk([]) })
      ).toThrow(new Error('Folder not found: /work/gone'))
    })

    it('refuses a file with the message the button has always shown', () => {
      expect(() =>
        resolveProjectFolder('/work/notes.txt', {
          homeDir: posixHome,
          platform: 'darwin',
          probe: disk([], ['/work/notes.txt'])
        })
      ).toThrow(new Error('Not a folder: /work/notes.txt'))
    })

    it('still accepts a relative or empty path when the caller does not ask for an absolute one', () => {
      // The button never refused these (the folder check decides); requireAbsolute is the tool's rule only.
      expect(
        resolveProjectFolder('work/repo', { homeDir: posixHome, platform: 'darwin', probe: disk(['work/repo']) })
      ).toBe('work/repo')
      expect(() => resolveProjectFolder('   ', { homeDir: posixHome, platform: 'darwin', probe: disk([]) })).toThrow(
        new Error('Folder not found: ')
      )
    })

    it('keeps a trailing slash or dot segment exactly as given', () => {
      const probe = disk(['/work/repo/', '/work/./repo'])
      expect(resolveProjectFolder('/work/repo/', { homeDir: posixHome, platform: 'darwin', probe })).toBe('/work/repo/')
      expect(resolveProjectFolder('/work/./repo', { homeDir: posixHome, platform: 'darwin', probe })).toBe(
        '/work/./repo'
      )
    })
  })

  describe('Windows: one spelling per folder, for the button and the tool alike', () => {
    for (const requireAbsolute of [false, true]) {
      const opts = { homeDir: winHome, platform: 'win32' as const, requireAbsolute }
      const mode = requireAbsolute ? 'register_project' : 'the button'

      it(`${mode}: ~ with a forward slash gives backslashes only`, () => {
        const probe = disk(['C:\\Profiles\\fixture\\work\\repo'])
        expect(resolveProjectFolder('  ~/work/repo ', { ...opts, probe })).toBe('C:\\Profiles\\fixture\\work\\repo')
        expect(probe.seen).toEqual(['C:\\Profiles\\fixture\\work\\repo'])
      })

      it(`${mode}: forward slashes, a trailing separator and dot segments become the platform's normal form`, () => {
        const probe = disk(['c:\\work\\repo', 'C:\\work\\repo', '\\\\server\\share\\repo'])
        expect(resolveProjectFolder('c:/work/repo/', { ...opts, probe })).toBe('c:\\work\\repo')
        expect(resolveProjectFolder('C:\\work\\.\\repo\\', { ...opts, probe })).toBe('C:\\work\\repo')
        expect(resolveProjectFolder('C:\\work\\x\\..\\repo', { ...opts, probe })).toBe('C:\\work\\repo')
        expect(resolveProjectFolder('//server/share/repo/', { ...opts, probe })).toBe('\\\\server\\share\\repo')
      })

      it(`${mode}: refusals name the stored spelling`, () => {
        expect(() => resolveProjectFolder('~/work/gone/', { ...opts, probe: disk([]) })).toThrow(
          new Error('Folder not found: C:\\Profiles\\fixture\\work\\gone')
        )
        expect(() => resolveProjectFolder('C:/work/a.txt', { ...opts, probe: disk([], ['C:\\work\\a.txt']) })).toThrow(
          new Error('Not a folder: C:\\work\\a.txt')
        )
      })
    }

    it('the button: a blank path stays blank and is refused, never resolved to the working folder', () => {
      const probe = disk([process.cwd()])
      expect(() => resolveProjectFolder('   ', { homeDir: winHome, platform: 'win32', probe })).toThrow(
        new Error('Folder not found: ')
      )
      expect(probe.seen).toEqual([''])
    })
  })

  describe('requireAbsolute (register_project)', () => {
    // On POSIX nothing collapses `..` lexically (after a link it names another folder),
    // so the tool asks the disk about the path as given and names that path in refusals.
    it('on POSIX asks the disk about the path as given, and names it in refusals', () => {
      const opts = { homeDir: posixHome, platform: 'darwin' as const, requireAbsolute: true }
      const probe = disk(['/work/./repo/', '/work/x/../repo', '/home/fixture/repo/'])
      expect(resolveProjectFolder('/work/./repo/', { ...opts, probe })).toBe('/work/./repo/')
      expect(resolveProjectFolder('/work/x/../repo', { ...opts, probe })).toBe('/work/x/../repo')
      expect(resolveProjectFolder('~/repo/', { ...opts, probe })).toBe('/home/fixture/repo/')
      expect(() => resolveProjectFolder('/work/gone/', { ...opts, probe })).toThrow(
        new Error('Folder not found: /work/gone/')
      )
      expect(probe.seen).toContain('/work/x/../repo')
    })

    it('refuses an empty path without touching the disk', () => {
      const probe = disk([])
      expect(() =>
        resolveProjectFolder('  ', { homeDir: posixHome, platform: 'darwin', probe, requireAbsolute: true })
      ).toThrow('A folder path is required')
      expect(probe.seen).toEqual([])
    })

    it('refuses a relative POSIX path, naming it, without touching the disk', () => {
      const probe = disk(['work/repo'])
      expect(() =>
        resolveProjectFolder('work/repo', { homeDir: posixHome, platform: 'darwin', probe, requireAbsolute: true })
      ).toThrow('Not an absolute path on this machine: work/repo')
      expect(probe.seen).toEqual([])
    })

    it('refuses a Windows path sent to a POSIX machine as not absolute here', () => {
      expect(() =>
        resolveProjectFolder('C:\\work\\repo', {
          homeDir: posixHome,
          platform: 'darwin',
          probe: disk(['C:\\work\\repo']),
          requireAbsolute: true
        })
      ).toThrow('Not an absolute path on this machine: C:\\work\\repo')
    })

    it('accepts an absolute or ~-based POSIX folder', () => {
      const opts = { homeDir: posixHome, platform: 'darwin' as const, requireAbsolute: true }
      expect(resolveProjectFolder('/work/repo', { ...opts, probe: disk(['/work/repo']) })).toBe('/work/repo')
      expect(resolveProjectFolder('~/repo', { ...opts, probe: disk(['/home/fixture/repo']) })).toBe(
        '/home/fixture/repo'
      )
    })

    it('accepts the Windows absolute forms: drive with either slash, UNC share, ~ with a backslash', () => {
      const opts = { homeDir: winHome, platform: 'win32' as const, requireAbsolute: true }
      expect(resolveProjectFolder('C:\\work\\repo', { ...opts, probe: disk(['C:\\work\\repo']) })).toBe(
        'C:\\work\\repo'
      )
      expect(resolveProjectFolder('d:/work/repo', { ...opts, probe: disk(['d:\\work\\repo']) })).toBe('d:\\work\\repo')
      expect(
        resolveProjectFolder('\\\\server\\share\\repo', { ...opts, probe: disk(['\\\\server\\share\\repo']) })
      ).toBe('\\\\server\\share\\repo')
      expect(resolveProjectFolder('~\\work', { ...opts, probe: disk(['C:\\Profiles\\fixture\\work']) })).toBe(
        'C:\\Profiles\\fixture\\work'
      )
    })

    it('refuses a drive-less rooted Windows path, saying the drive is missing', () => {
      const probe = disk(['\\work\\repo'])
      expect(() =>
        resolveProjectFolder('\\work\\repo', { homeDir: winHome, platform: 'win32', probe, requireAbsolute: true })
      ).toThrow('Path has no drive letter: \\work\\repo')
      expect(() =>
        resolveProjectFolder('/work/repo', { homeDir: winHome, platform: 'win32', probe, requireAbsolute: true })
      ).toThrow('Path has no drive letter: /work/repo')
      expect(probe.seen).toEqual([])
    })

    it('refuses drive-relative and plain relative Windows paths as not absolute', () => {
      const probe = disk(['C:work', 'work\\repo'])
      for (const path of ['C:work', 'work\\repo'])
        expect(() =>
          resolveProjectFolder(path, { homeDir: winHome, platform: 'win32', probe, requireAbsolute: true })
        ).toThrow(`Not an absolute path on this machine: ${path}`)
      expect(probe.seen).toEqual([])
    })

    it('still refuses a missing folder or a file after the path passes, and never creates anything', () => {
      const opts = { homeDir: winHome, platform: 'win32' as const, requireAbsolute: true }
      expect(() => resolveProjectFolder('C:\\work\\gone', { ...opts, probe: disk([]) })).toThrow(
        'Folder not found: C:\\work\\gone'
      )
      expect(() => resolveProjectFolder('C:\\work\\a.txt', { ...opts, probe: disk([], ['C:\\work\\a.txt']) })).toThrow(
        'Not a folder: C:\\work\\a.txt'
      )
    })
  })
})

describe('projectFolderKey', () => {
  it('treats Windows spellings of one folder as the same: case, either slash, a trailing separator', () => {
    const key = projectFolderKey('C:\\Work\\Repo', 'win32')
    for (const same of ['c:\\work\\repo', 'C:/work/repo', 'C:\\WORK\\REPO\\', 'c:/Work/Repo/', 'C:\\work\\.\\repo'])
      expect(projectFolderKey(same, 'win32')).toBe(key)
    expect(projectFolderKey('C:\\work\\repo2', 'win32')).not.toBe(key)
    expect(projectFolderKey('D:\\work\\repo', 'win32')).not.toBe(key)
    expect(projectFolderKey('\\\\Server\\Share\\Repo\\', 'win32')).toBe(
      projectFolderKey('//server/share/repo', 'win32')
    )
  })

  it('on POSIX ignores repeated slashes, dot segments and a trailing slash, but keeps case and every ..', () => {
    const key = projectFolderKey('/work/repo', 'darwin')
    expect(projectFolderKey('/work/repo/', 'darwin')).toBe(key)
    expect(projectFolderKey('/work/./repo', 'linux')).toBe(key)
    expect(projectFolderKey('//work//repo//', 'darwin')).toBe(key)
    expect(projectFolderKey('/work/Repo', 'darwin')).not.toBe(key)
    expect(projectFolderKey('/work/x/../repo', 'darwin')).toBe('/work/x/../repo')
    expect(projectFolderKey('/work/link/..', 'linux')).toBe('/work/link/..')
    expect(projectFolderKey('work/./repo/', 'darwin')).toBe('work/repo')
    expect(projectFolderKey('/', 'darwin')).toBe('/')
  })
})

describe('registerProjectFolder', () => {
  // In memory, like the Windows-green boot tests: no database file, so no folder Windows refuses to remove.
  function store(): ProjectStore {
    return new ProjectStore(openDatabase(':memory:'))
  }
  const win = { homeDir: winHome, platform: 'win32' as const }

  it('creates a project for a new folder and reports existing:false', () => {
    const projects = store()
    const result = registerProjectFolder(
      projects,
      { name: '  Repo  ', path: 'C:\\work\\repo' },
      {
        ...win,
        probe: disk(['C:\\work\\repo'])
      }
    )
    expect(result).toEqual({ id: expect.any(String), name: 'Repo', rootPath: 'C:\\work\\repo', existing: false })
    expect(projects.listProjects().map((p) => [p.id, p.name, p.rootPath])).toEqual([
      [result.id, 'Repo', 'C:\\work\\repo']
    ])
  })

  it('returns the registered project for another spelling of the same Windows folder and creates nothing', () => {
    const projects = store()
    const first = projects.createProject('Repo', 'C:\\Work\\Repo')
    const probe = disk(['c:\\work\\repo'])
    const again = registerProjectFolder(projects, { name: 'Other name', path: 'c:/work/repo/' }, { ...win, probe })
    expect(again).toEqual({ id: first.id, name: 'Repo', rootPath: 'C:\\Work\\Repo', existing: true })
    expect(projects.listProjects()).toHaveLength(1)
  })

  it('on a case-sensitive POSIX disk a trailing slash is the same folder but a different case is not', () => {
    const projects = store()
    const first = projects.createProject('Repo', '/work/repo')
    const probe = disk(['/work/repo', '/work/repo/', '/work/Repo'], [], { '/work/repo/': '/work/repo' })
    const opts = { homeDir: posixHome, platform: 'darwin' as const, probe }
    expect(registerProjectFolder(projects, { name: 'Repo', path: '/work/repo/' }, opts)).toMatchObject({
      id: first.id,
      existing: true
    })
    expect(registerProjectFolder(projects, { name: 'Repo', path: '/work/Repo' }, opts)).toMatchObject({
      rootPath: '/work/Repo',
      existing: false
    })
    expect(projects.listProjects()).toHaveLength(2)
  })

  it('refuses an empty name and a name over 80 characters, creating nothing', () => {
    const projects = store()
    const probe = disk(['C:\\work\\repo'])
    expect(() => registerProjectFolder(projects, { name: '   ', path: 'C:\\work\\repo' }, { ...win, probe })).toThrow(
      'Project name is empty'
    )
    expect(() =>
      registerProjectFolder(projects, { name: 'x'.repeat(81), path: 'C:\\work\\repo' }, { ...win, probe })
    ).toThrow('Project name is 81 characters; the limit is 80')
    expect(
      registerProjectFolder(projects, { name: 'x'.repeat(80), path: 'C:\\work\\repo' }, { ...win, probe })
    ).toMatchObject({ existing: false })
    expect(projects.listProjects()).toHaveLength(1)
  })

  // Project names reach agent prompts as plain text, so reject control characters.
  it.each([
    ['a line feed', 'Re\npo'],
    ['a carriage return', 'Re\rpo'],
    ['a tab', 'Re\tpo'],
    ['a NUL', 'Re\u0000po'],
    ['an escape sequence', '\u001b[31mRepo'],
    ['DEL', 'Re\u007fpo'],
    ['a C1 next-line', 'Re\u0085po'],
    ['a line separator', 'Re\u2028po'],
    ['a paragraph separator', 'Re\u2029po']
  ])('refuses a name with %s, creating nothing', (_what, name) => {
    const projects = store()
    expect(() =>
      registerProjectFolder(projects, { name, path: 'C:\\work\\repo' }, { ...win, probe: disk(['C:\\work\\repo']) })
    ).toThrow('Project name cannot contain control characters or line breaks.')
    expect(projects.listProjects()).toEqual([])
  })

  it('accepts a name with spaces, punctuation and non-ASCII letters', () => {
    const name = 'Café — Ops (v2)'
    expect(
      registerProjectFolder(store(), { name, path: 'C:\\work\\repo' }, { ...win, probe: disk(['C:\\work\\repo']) })
    ).toMatchObject({ name, existing: false })
  })

  it('refuses each bad path through the shared check, creating nothing', () => {
    const projects = store()
    const probe = disk([], ['C:\\work\\a.txt'])
    for (const [path, message] of [
      ['work\\repo', 'Not an absolute path on this machine: work\\repo'],
      ['\\work\\repo', 'Path has no drive letter: \\work\\repo'],
      ['C:\\work\\gone', 'Folder not found: C:\\work\\gone'],
      ['C:\\work\\a.txt', 'Not a folder: C:\\work\\a.txt']
    ])
      expect(() => registerProjectFolder(projects, { name: 'Repo', path }, { ...win, probe })).toThrow(message)
    expect(projects.listProjects()).toEqual([])
  })
})

// A folder that exists is identified by the OS's own canonical path, so 8.3
// short names, junctions, symlinks, case on a case-insensitive volume and NFC/NFD names are one project.
describe('folder identity: the canonical path of an existing folder', () => {
  const store = (): ProjectStore => new ProjectStore(openDatabase(':memory:'))
  const win = { homeDir: winHome, platform: 'win32' as const }

  it('stores the canonical path and finds it again from a Windows 8.3 short name', () => {
    const projects = store()
    const probe = disk(['C:\\PROGRA~1\\app', 'c:\\program files\\app', 'C:\\Program Files\\app'], [], {
      'C:\\PROGRA~1\\app': 'C:\\Program Files\\app',
      'c:\\program files\\app': 'C:\\Program Files\\app'
    })
    const first = registerProjectFolder(projects, { name: 'App', path: 'C:\\PROGRA~1\\app' }, { ...win, probe })
    expect(first).toMatchObject({ rootPath: 'C:\\Program Files\\app', existing: false })
    expect(registerProjectFolder(projects, { name: 'App', path: 'c:/program files/app/' }, { ...win, probe })).toEqual({
      ...first,
      existing: true
    })
    expect(projects.listProjects()).toHaveLength(1)
  })

  it('treats a junction and its target as one folder', () => {
    const projects = store()
    const probe = disk(['D:\\real\\repo', 'C:\\link'], [], { 'C:\\link': 'D:\\real\\repo' })
    const first = registerProjectFolder(projects, { name: 'Repo', path: 'D:\\real\\repo' }, { ...win, probe })
    expect(registerProjectFolder(projects, { name: 'Repo', path: 'C:\\link' }, { ...win, probe })).toEqual({
      ...first,
      existing: true
    })
  })

  it('refuses the Windows device path forms with a plain message, without touching the disk', () => {
    const probe = disk(['\\\\?\\C:\\work\\repo'])
    for (const path of [
      '\\\\?\\C:\\work\\repo',
      '\\\\?\\UNC\\server\\share\\repo',
      '\\\\.\\C:\\work\\repo',
      '//?/C:/work/repo',
      '//./C:/work/repo'
    ])
      expect(() => registerProjectFolder(store(), { name: 'Repo', path }, { ...win, probe })).toThrow(
        `Device path forms are not accepted: ${path}`
      )
    expect(probe.seen).toEqual([])
  })

  it('falls back to the textual key for a stored row whose folder no longer exists', () => {
    const probe = disk(['C:\\work\\other'])
    const rows = [{ id: 'gone', name: 'Gone', rootPath: 'C:\\Work\\Gone', createdAt: 1, updatedAt: 1 }]
    expect(findProjectByFolder(rows, 'c:/work/gone/', { ...win, probe })?.id).toBe('gone')
    expect(findProjectByFolder(rows, 'C:\\work\\other', { ...win, probe })).toBeUndefined()
  })
})

// Which row answers, which rows never match, and the bare UNC message.
describe('matching edge cases', () => {
  const row = (id: string, rootPath: string, createdAt: number): Project => ({
    id,
    name: id,
    rootPath,
    createdAt,
    updatedAt: createdAt
  })
  const win = { homeDir: winHome, platform: 'win32' as const }

  it('answers with the OLDEST of duplicate rows (creation time, then id), whatever the sidebar order', () => {
    const probe = disk(['C:\\work\\repo'])
    const rows = [row('b', 'C:\\work\\repo', 5), row('a', 'c:/work/repo', 5), row('c', 'C:\\Work\\Repo\\', 2)]
    expect(findProjectByFolder(rows, 'C:\\work\\repo', { ...win, probe })?.id).toBe('c')
    expect(findProjectByFolder(rows.slice(0, 2), 'C:\\work\\repo', { ...win, probe })?.id).toBe('a')
  })

  // Two spellings of the same folder on a case-insensitive volume can match separate stored rows.
  it('register_project and the matcher spawn_worker uses pick the same row for the same input', () => {
    let now = 1
    const projects = new ProjectStore(openDatabase(':memory:'), () => now++)
    const older = projects.createProject('older-lower', '/home/fixture/myrepo')
    projects.createProject('newer-canon', '/home/fixture/MyRepo')
    const probe = disk(['/home/fixture/myrepo', '/home/fixture/MyRepo'], [], {
      '/home/fixture/myrepo': '/home/fixture/MyRepo'
    })
    const opts = { homeDir: posixHome, platform: 'darwin' as const, probe }
    expect(registerProjectFolder(projects, { name: 'R', path: '/home/fixture/myrepo' }, opts).id).toBe(older.id)
    expect(findProjectByFolder(projects.listProjects(), '/home/fixture/myrepo', opts)?.id).toBe(older.id)
  })

  it('register_project returns the oldest duplicate the button left, after the sidebar was reordered', () => {
    let now = 100
    const projects = new ProjectStore(openDatabase(':memory:'), () => now++)
    const older = projects.createProject('Older', '/work/repo')
    const newer = projects.createProject('Newer', '/work/repo')
    projects.reorderProjects([newer.id, older.id])
    expect(projects.listProjects()[0].id).toBe(newer.id)
    const opts = { homeDir: posixHome, platform: 'darwin' as const, probe: disk(['/work/repo']) }
    expect(registerProjectFolder(projects, { name: 'Repo', path: '/work/repo' }, opts)).toMatchObject({
      id: older.id,
      existing: true
    })
  })

  it('never matches a stored row whose path is not absolute here', () => {
    const cwdChild = join(process.cwd(), 'src')
    expect(findProjectByFolder([row('rel', 'src', 1)], cwdChild)).toBeUndefined()
    const probe = disk(['C:\\work\\repo'])
    const rows = [row('rel', 'work\\repo', 1), row('rooted', '\\work\\repo', 1), row('drive-rel', 'C:work\\repo', 1)]
    expect(findProjectByFolder(rows, 'C:\\work\\repo', { ...win, probe })).toBeUndefined()
  })

  it.each(['\\\\server', '\\\\server\\', '//server', '//server/'])(
    'a bare UNC host %s is refused for its missing share name',
    (path) => {
      expect(() => resolveProjectFolder(path, { ...win, probe: disk([]), requireAbsolute: true })).toThrow(
        `UNC path has no share name: ${path}`
      )
    }
  )
})

// Matching never blocks the main process on a dead network share. Pass 1 compares
// textual keys and touches no stored row; pass 2 (only when pass 1 found nothing) canonicalises stored
// rows, except rows on a network location, which compare by textual key only.
describe('matching without disk calls on stored rows where it can be avoided', () => {
  const row = (id: string, rootPath: string, createdAt = 1): Project => ({
    id,
    name: id,
    rootPath,
    createdAt,
    updatedAt: createdAt
  })
  /** A disk that records every realpath call (folderIdentity swallows errors, so a throwing probe proves nothing). */
  function counting(folders: string[], canonical: Record<string, string> = {}): FolderProbe & { calls: string[] } {
    const base = disk(folders, [], canonical)
    const calls: string[] = []
    return {
      ...base,
      calls,
      realpath: (path) => {
        calls.push(path)
        return base.realpath(path)
      }
    }
  }

  it('an exact-spelling match makes no disk call on any stored row', () => {
    const probe = counting(['C:\\work\\repo', 'C:\\work\\other', 'D:\\elsewhere'])
    const rows = [row('other', 'C:\\work\\other'), row('far', 'D:\\elsewhere'), row('repo', 'C:\\work\\repo')]
    expect(findProjectByFolder(rows, 'C:\\work\\repo', { platform: 'win32', probe })?.id).toBe('repo')
    expect(probe.calls).toEqual(['C:\\work\\repo']) // the input only
  })

  it('Windows: a UNC row is never canonicalised, but still matches by its textual key', () => {
    const probe = counting(['C:\\work\\repo', 'C:\\link'], { 'C:\\link': 'C:\\work\\repo' })
    const rows = [row('nas', '\\\\nas\\share\\repo'), row('fwd', '//nas/share/other'), row('link', 'C:\\link')]
    expect(findProjectByFolder(rows, 'C:\\work\\repo', { platform: 'win32', probe })?.id).toBe('link')
    expect(probe.calls).not.toContain('\\\\nas\\share\\repo')
    expect(probe.calls).not.toContain('//nas/share/other')
    const unc = counting(['\\\\nas\\share\\repo'])
    expect(
      findProjectByFolder([row('nas', '\\\\NAS\\Share\\Repo\\')], '\\\\nas\\share\\repo', {
        platform: 'win32',
        probe: unc
      })?.id
    ).toBe('nas')
    expect(unc.calls).toEqual(['\\\\nas\\share\\repo'])
  })

  it('Windows: a mapped drive input is canonicalised to its share and finds the UNC row without touching it', () => {
    const probe = counting(['Z:\\repo'], { 'Z:\\repo': '\\\\nas\\share\\repo' })
    expect(
      findProjectByFolder([row('nas', '\\\\nas\\share\\repo')], 'Z:\\repo', { platform: 'win32', probe })?.id
    ).toBe('nas')
    expect(probe.calls).toEqual(['Z:\\repo'])
  })

  it('macOS: rows under /Volumes or /Network (any case) are never canonicalised', () => {
    const probe = counting(['/home/fixture/repo', '/home/fixture/link'], {
      '/home/fixture/link': '/home/fixture/repo'
    })
    const rows = [
      row('vol', '/Volumes/nas/repo'),
      row('vol-lower', '/volumes/nas/other'),
      row('net', '/Network/srv/repo'),
      row('link', '/home/fixture/link')
    ]
    expect(findProjectByFolder(rows, '/home/fixture/repo', { platform: 'darwin', probe })?.id).toBe('link')
    for (const network of ['/Volumes/nas/repo', '/volumes/nas/other', '/Network/srv/repo'])
      expect(probe.calls).not.toContain(network)
  })

  it('Linux: rows under /mnt or /media are never canonicalised', () => {
    const probe = counting(['/home/fixture/repo', '/home/fixture/link'], { '/home/fixture/link': '/home/fixture/repo' })
    const rows = [row('mnt', '/mnt/nas/repo'), row('media', '/media/usb/repo'), row('link', '/home/fixture/link')]
    expect(findProjectByFolder(rows, '/home/fixture/repo', { platform: 'linux', probe })?.id).toBe('link')
    expect(probe.calls).not.toContain('/mnt/nas/repo')
    expect(probe.calls).not.toContain('/media/usb/repo')
  })

  // The network test reads the folder KEY, so other spellings of a network row
  // (repeated slashes, a dot segment) are network rows too.
  it('rows spelled //Volumes, /./Volumes or //mnt are still network rows and never canonicalised', () => {
    const mac = counting(['/home/fixture/repo'])
    const macRows = [row('dbl', '//Volumes/nas/repo'), row('dot', '/./Volumes/nas/other'), row('net', '/Network//srv')]
    expect(findProjectByFolder(macRows, '/home/fixture/repo', { platform: 'darwin', probe: mac })).toBeUndefined()
    expect(mac.calls).toEqual(['/home/fixture/repo'])
    const linux = counting(['/home/fixture/repo'])
    const linuxRows = [row('dbl', '//mnt/nas/repo'), row('dot', '/./media/usb/repo')]
    expect(findProjectByFolder(linuxRows, '/home/fixture/repo', { platform: 'linux', probe: linux })).toBeUndefined()
    expect(linux.calls).toEqual(['/home/fixture/repo'])
  })

  it('the canonical pass runs only when no stored row matches textually', () => {
    const probe = counting(['/home/fixture/repo', '/home/fixture/link'], { '/home/fixture/link': '/home/fixture/repo' })
    const rows = [row('link', '/home/fixture/link', 1), row('same', '/home/fixture/repo/', 2)]
    expect(findProjectByFolder(rows, '/home/fixture/repo', { platform: 'linux', probe })?.id).toBe('same')
    expect(probe.calls).toEqual(['/home/fixture/repo'])
  })
})

// Register_project refuses folders that would collide with Vibechemy
// itself. The button is unchanged (resolveProjectFolder still accepts ~; only the tool's rules refuse it).
describe('register_project refuses folders that collide with Vibechemy', () => {
  const store = (): ProjectStore => new ProjectStore(openDatabase(':memory:'))
  const runtime = '/home/fixture/.vibechemy'
  const data = '/home/fixture/Library/Application Support/vibechemy'
  const devData = '/home/fixture/Library/Application Support/vibechemy-dev'
  const posixOpts = (probe: FolderProbe): Parameters<typeof registerProjectFolder>[2] => ({
    homeDir: posixHome,
    platform: 'darwin',
    probe,
    dataDirs: [data, devData]
  })
  const posixDisk = disk(
    [
      '/',
      posixHome,
      `${runtime}`,
      `${runtime}/worktrees/vibechemy/abc123`,
      data,
      `${data}/session-host`,
      devData,
      `${devData}/logs`,
      '/home',
      '/home/fixture/work',
      '/home/fixture/.vibechemy-old',
      '/home/fixture/' // the disk answers a trailing slash too, and canonicalises it away
    ],
    [],
    { '/home/fixture/': posixHome }
  )

  it.each([
    ['~', 'This is the home folder'],
    ['/home/fixture/', 'This is the home folder'],
    ['/', 'A filesystem root cannot be a project'],
    [runtime, "inside Vibechemy's runtime folder"],
    [`${runtime}/worktrees/vibechemy/abc123`, "inside Vibechemy's runtime folder"],
    [data, "inside Vibechemy's data folder"],
    [`${data}/session-host`, "inside Vibechemy's data folder"],
    [devData, "inside Vibechemy's data folder"],
    [`${devData}/logs`, "inside Vibechemy's data folder"]
  ])('POSIX: refuses %s', (path, reason) => {
    const projects = store()
    expect(() => registerProjectFolder(projects, { name: 'X', path }, posixOpts(posixDisk))).toThrow(reason)
    expect(projects.listProjects()).toEqual([])
  })

  it('POSIX: accepts a folder in the home, its parent, and a sibling whose name only starts like the runtime folder', () => {
    const projects = store()
    for (const path of ['/home/fixture/work', '/home', '/home/fixture/.vibechemy-old'])
      expect(registerProjectFolder(projects, { name: 'X', path }, posixOpts(posixDisk))).toMatchObject({
        existing: false
      })
  })

  it('refuses a link whose real folder is inside the runtime folder', () => {
    const probe = disk(['/home/fixture/work/link'], [], {
      '/home/fixture/work/link': `${runtime}/worktrees/vibechemy/abc123`
    })
    expect(() =>
      registerProjectFolder(store(), { name: 'X', path: '/home/fixture/work/link' }, posixOpts(probe))
    ).toThrow("inside Vibechemy's runtime folder")
  })

  it.each([
    ['c:\\profiles\\FIXTURE', 'This is the home folder'],
    ['C:\\', 'A filesystem root cannot be a project'],
    ['d:/', 'A filesystem root cannot be a project'],
    ['\\\\server\\share', 'A filesystem root cannot be a project'],
    ['C:\\Profiles\\fixture\\.vibechemy\\worktrees\\x', "inside Vibechemy's runtime folder"],
    ['C:\\Profiles\\fixture\\AppData\\Roaming\\vibechemy\\logs', "inside Vibechemy's data folder"],
    ['C:\\Profiles\\fixture\\AppData\\Roaming\\vibechemy-dev', "inside Vibechemy's data folder"]
  ])('Windows: refuses %s', (path, reason) => {
    const probe = disk([win32.resolve(path)])
    const opts = {
      homeDir: winHome,
      platform: 'win32' as const,
      probe,
      dataDirs: [
        'C:\\Profiles\\fixture\\AppData\\Roaming\\vibechemy',
        'C:\\Profiles\\fixture\\AppData\\Roaming\\vibechemy-dev'
      ]
    }
    expect(() => registerProjectFolder(store(), { name: 'X', path }, opts)).toThrow(reason)
  })

  // On macOS the same folder also answers under /System/Volumes/Data and
  // realpath keeps that prefix, which would walk around the refusals above. Refuse it; do not equate it.
  it.each([
    ['/System/Volumes/Data/home/fixture/repo', '/home/fixture/repo'],
    ['/system/volumes/data/home/fixture/repo', '/home/fixture/repo'],
    ['/System/Volumes/Data', '/']
  ])('macOS: refuses %s and names the ordinary path', (path, ordinary) => {
    const canonical = path.replace(/^\/system\/volumes\/data/i, '/System/Volumes/Data')
    const probe = disk([path, canonical], [], { [path]: canonical })
    expect(() =>
      registerProjectFolder(store(), { name: 'X', path }, { homeDir: posixHome, platform: 'darwin', probe })
    ).toThrow(`Give the ordinary path instead: ${ordinary}`)
  })

  it('macOS: refuses a link whose canonical path is under /System/Volumes/Data; Linux has no such rule', () => {
    const probe = disk(['/home/fixture/link', '/System/Volumes/Data/x'], [], {
      '/home/fixture/link': '/System/Volumes/Data/home/fixture/repo'
    })
    expect(() =>
      registerProjectFolder(
        store(),
        { name: 'X', path: '/home/fixture/link' },
        { homeDir: posixHome, platform: 'darwin', probe }
      )
    ).toThrow('Give the ordinary path instead: /home/fixture/repo')
    expect(
      registerProjectFolder(
        store(),
        { name: 'X', path: '/System/Volumes/Data/x' },
        { homeDir: posixHome, platform: 'linux', probe }
      )
    ).toMatchObject({ existing: false })
  })

  it('the button still accepts the home folder (its rules are unchanged)', () => {
    expect(resolveProjectFolder('~', { homeDir: posixHome, platform: 'darwin', probe: posixDisk })).toBe(posixHome)
  })
})

describe('on this machine, with the real disk', () => {
  const roots: string[] = []
  afterEach(() => removeAll(roots.splice(0)))
  function scratch(): { dir: string; file: string } {
    const dir = mkdtempSync(join(tmpdir(), 'mc-project-folder-'))
    roots.push(dir)
    const file = join(dir, 'notes.txt')
    writeFileSync(file, 'x')
    return { dir, file }
  }

  it.runIf(process.platform === 'win32')('checks real Windows folders and keys their spellings together', () => {
    const { dir, file } = scratch()
    expect(resolveProjectFolder(dir, { requireAbsolute: true })).toBe(dir)
    expect(() => resolveProjectFolder(file, { requireAbsolute: true })).toThrow(`Not a folder: ${file}`)
    expect(() => resolveProjectFolder(join(dir, 'gone'), { requireAbsolute: true })).toThrow('Folder not found')
    expect(() => resolveProjectFolder('relative\\repo', { requireAbsolute: true })).toThrow('Not an absolute path')
    expect(() => resolveProjectFolder('\\no-drive\\repo', { requireAbsolute: true })).toThrow(
      'Path has no drive letter'
    )
    const other = `${dir.toUpperCase().replace(/\\/g, '/')}/`
    expect(resolveProjectFolder(other, { requireAbsolute: true })).toBe(win32.resolve(other))
    expect(projectFolderKey(other)).toBe(projectFolderKey(dir))
  })

  it.runIf(process.platform !== 'win32')('checks real POSIX folders and keys a trailing slash together', () => {
    const { dir, file } = scratch()
    expect(resolveProjectFolder(dir, { requireAbsolute: true })).toBe(dir)
    expect(() => resolveProjectFolder(file, { requireAbsolute: true })).toThrow(`Not a folder: ${file}`)
    expect(() => resolveProjectFolder(join(dir, 'gone'), { requireAbsolute: true })).toThrow('Folder not found')
    expect(() => resolveProjectFolder('relative/repo', { requireAbsolute: true })).toThrow('Not an absolute path')
    expect(resolveProjectFolder(`${dir}/`, { requireAbsolute: true })).toBe(`${dir}/`)
    expect(projectFolderKey(`${dir}/`)).toBe(projectFolderKey(dir))
  })

  // Point the test home at an actual scratch directory. Expanding ~/work/repo on Windows then
  // produces mixed separators before the path is normalised.
  it.runIf(process.platform === 'win32')(
    'on Windows the home shortcut and mixed separators give one backslash spelling, for the button and the tool',
    () => {
      const { dir } = scratch()
      mkdirSync(join(dir, 'sub'))
      for (const requireAbsolute of [false, true]) {
        expect(resolveProjectFolder('~', { requireAbsolute })).toBe(win32.resolve(homedir()))
        expect(resolveProjectFolder('~/sub', { homeDir: dir, requireAbsolute })).toBe(join(dir, 'sub'))
        expect(resolveProjectFolder('  ~\\sub\\ ', { homeDir: dir, requireAbsolute })).toBe(join(dir, 'sub'))
        expect(resolveProjectFolder(`${dir}/sub/`, { requireAbsolute })).toBe(join(dir, 'sub'))
        expect(resolveProjectFolder(`${dir}\\.\\x\\..\\sub`, { requireAbsolute })).toBe(join(dir, 'sub'))
        expect(() => resolveProjectFolder('~/gone/', { homeDir: dir, requireAbsolute })).toThrow(
          new Error(`Folder not found: ${join(dir, 'gone')}`)
        )
        expect(() => resolveProjectFolder(`${dir}/notes.txt`, { requireAbsolute })).toThrow(
          new Error(`Not a folder: ${join(dir, 'notes.txt')}`)
        )
      }
    }
  )

  it.runIf(process.platform !== 'win32')(
    'on POSIX both callers check the home-shortcut path as given, and the tool stores its canonical path',
    () => {
      const { dir } = scratch()
      mkdirSync(join(dir, 'sub'))
      expect(resolveProjectFolder('~', { requireAbsolute: true })).toBe(homedir())
      for (const requireAbsolute of [false, true]) {
        expect(resolveProjectFolder('~/sub/', { homeDir: dir, requireAbsolute })).toBe(`${dir}/sub/`)
        expect(resolveProjectFolder('~/./sub', { homeDir: dir, requireAbsolute })).toBe(`${dir}/./sub`)
      }
      expect(() => resolveProjectFolder('~/gone/', { homeDir: dir, requireAbsolute: true })).toThrow(
        new Error(`Folder not found: ${dir}/gone/`)
      )
      const projects = new ProjectStore(openDatabase(':memory:'))
      expect(registerProjectFolder(projects, { name: 'Sub', path: '~/./sub/' }, { homeDir: dir }).rootPath).toBe(
        realpathSync.native(join(dir, 'sub'))
      )
    }
  )

  // What this host's own volume can show. Each case asserts what the OS reports, so it
  // holds on a case-sensitive or normalisation-sensitive volume too.
  describe('one project per real folder', () => {
    const store = (): ProjectStore => new ProjectStore(openDatabase(':memory:'))

    it('a spelling in another case is the same project exactly when this volume folds case', () => {
      const { dir } = scratch()
      mkdirSync(join(dir, 'MyRepo'))
      const projects = store()
      const first = registerProjectFolder(projects, { name: 'Repo', path: join(dir, 'MyRepo') })
      expect(first.rootPath).toBe(realpathSync.native(join(dir, 'MyRepo')))
      const lower = join(dir, 'myrepo')
      if (existsSync(lower)) {
        expect(registerProjectFolder(projects, { name: 'Repo', path: lower })).toEqual({ ...first, existing: true })
      } else {
        expect(() => registerProjectFolder(projects, { name: 'Repo', path: lower })).toThrow('Folder not found')
      }
      expect(projects.listProjects()).toHaveLength(1)
    })

    it('a link to a registered folder is the same project, and stores the target', () => {
      const { dir } = scratch()
      mkdirSync(join(dir, 'target'))
      symlinkSync(join(dir, 'target'), join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
      const projects = store()
      const viaLink = registerProjectFolder(projects, { name: 'Repo', path: join(dir, 'link') })
      expect(viaLink.rootPath).toBe(realpathSync.native(join(dir, 'target')))
      expect(registerProjectFolder(projects, { name: 'Repo', path: join(dir, 'target') })).toEqual({
        ...viaLink,
        existing: true
      })
    })

    it('an NFC and an NFD spelling are the same project exactly when this volume equates them', () => {
      const { dir } = scratch()
      const nfc = join(dir, 'caf\u00e9')
      const nfd = join(dir, 'cafe\u0301')
      mkdirSync(nfc)
      const projects = store()
      const first = registerProjectFolder(projects, { name: 'Cafe', path: nfc })
      if (existsSync(nfd)) {
        expect(registerProjectFolder(projects, { name: 'Cafe', path: nfd })).toEqual({ ...first, existing: true })
      } else {
        expect(() => registerProjectFolder(projects, { name: 'Cafe', path: nfd })).toThrow('Folder not found')
      }
      expect(projects.listProjects()).toHaveLength(1)
    })

    it('refuses the real home, the runtime folder through a link, and the data folder (Y3)', () => {
      const { dir } = scratch()
      const home = join(dir, 'home')
      const data = join(dir, 'appdata', 'vibechemy')
      mkdirSync(join(home, '.vibechemy', 'worktrees', 'x'), { recursive: true })
      mkdirSync(join(home, 'work'))
      mkdirSync(data, { recursive: true })
      symlinkSync(
        join(home, '.vibechemy', 'worktrees', 'x'),
        join(home, 'work', 'link'),
        process.platform === 'win32' ? 'junction' : 'dir'
      )
      const opts = { homeDir: home, dataDirs: [data] }
      const projects = store()
      expect(() => registerProjectFolder(projects, { name: 'X', path: '~' }, opts)).toThrow('This is the home folder')
      expect(() => registerProjectFolder(projects, { name: 'X', path: '~/work/link' }, opts)).toThrow(
        "inside Vibechemy's runtime folder"
      )
      expect(() => registerProjectFolder(projects, { name: 'X', path: data }, opts)).toThrow(
        "inside Vibechemy's data folder"
      )
      expect(registerProjectFolder(projects, { name: 'X', path: '~/work' }, opts)).toMatchObject({ existing: false })
      expect(projects.listProjects()).toHaveLength(1)
    })

    // Create a, b/sub, and a/link -> b/sub. On POSIX a/link/.. IS b.
    function linkScene(): { a: string; b: string; dotdot: string; missing: string } {
      // Canonical from the start (macOS temp sits under the /var link), so a textual match is possible.
      const dir = realpathSync.native(scratch().dir)
      mkdirSync(join(dir, 'a'))
      mkdirSync(join(dir, 'b', 'sub'), { recursive: true })
      symlinkSync(join(dir, 'b', 'sub'), join(dir, 'a', 'link'), process.platform === 'win32' ? 'junction' : 'dir')
      const sep = process.platform === 'win32' ? '\\' : '/'
      return {
        a: join(dir, 'a'),
        b: join(dir, 'b'),
        dotdot: `${join(dir, 'a', 'link')}${sep}..`,
        missing: `${join(dir, 'a', 'missing')}${sep}..`
      }
    }

    it.runIf(process.platform !== 'win32')('POSIX: register_project registers b for a/link/..', () => {
      const { b, dotdot } = linkScene()
      expect(registerProjectFolder(store(), { name: 'B', path: dotdot }).rootPath).toBe(realpathSync.native(b))
    })

    it.runIf(process.platform !== 'win32')(
      'POSIX: a/link/.. never finds project A, and finds B when both exist',
      () => {
        const { a, b, dotdot } = linkScene()
        let now = 1
        const projects = new ProjectStore(openDatabase(':memory:'), () => now++)
        const projectA = projects.createProject('A', realpathSync.native(a))
        expect(findProjectByFolder(projects.listProjects(), dotdot)).toBeUndefined()
        const projectB = projects.createProject('B', realpathSync.native(b))
        expect(findProjectByFolder(projects.listProjects(), dotdot)?.id).toBe(projectB.id)
        expect(projectA.createdAt).toBeLessThan(projectB.createdAt)
      }
    )

    it.runIf(process.platform !== 'win32')(
      'POSIX: a button row stored raw as a/link/.. is found from b, not from a',
      () => {
        const { a, b, dotdot } = linkScene()
        const projects = new ProjectStore(openDatabase(':memory:'))
        const raw = projects.createProject('Raw', dotdot)
        expect(findProjectByFolder(projects.listProjects(), b)?.id).toBe(raw.id)
        expect(findProjectByFolder(projects.listProjects(), a)).toBeUndefined()
      }
    )

    it.runIf(process.platform !== 'win32')(
      'POSIX: a/missing/.. is refused as not found, naming the path as given',
      () => {
        const { missing } = linkScene()
        expect(() => registerProjectFolder(store(), { name: 'X', path: missing })).toThrow(
          new Error(`Folder not found: ${missing}`)
        )
      }
    )

    // Win32 collapses parent segments before looking up the path on disk. Compare win32.resolve
    // with the filesystem result.
    it.runIf(process.platform === 'win32')(
      'Windows: the OS itself names a\\link\\.. as a, and so does the tool',
      () => {
        const { a, dotdot } = linkScene()
        expect(realpathSync.native(dotdot)).toBe(realpathSync.native(a))
        const projects = new ProjectStore(openDatabase(':memory:'))
        const registered = registerProjectFolder(projects, { name: 'A', path: dotdot })
        expect(registered.rootPath).toBe(realpathSync.native(a))
        expect(findProjectByFolder(projects.listProjects(), dotdot)?.id).toBe(registered.id)
      }
    )

    it.runIf(process.platform === 'darwin')(
      'on macOS a real folder and the real home under /System/Volumes/Data are refused (W2)',
      () => {
        const { dir } = scratch()
        const viaData = `/System/Volumes/Data${realpathSync.native(dir)}`
        expect(() => registerProjectFolder(store(), { name: 'X', path: viaData })).toThrow(
          `Give the ordinary path instead: ${realpathSync.native(dir)}`
        )
        expect(() => registerProjectFolder(store(), { name: 'X', path: `/System/Volumes/Data${homedir()}` })).toThrow(
          `Give the ordinary path instead: ${homedir()}`
        )
      }
    )

    it.runIf(process.platform === 'darwin')('on macOS /var and /private/var are the same project', () => {
      const { dir } = scratch()
      const real = realpathSync.native(dir)
      const projects = store()
      const first = registerProjectFolder(projects, { name: 'Tmp', path: dir })
      const other = real.startsWith('/private/') ? real : `/private${real}`
      expect(registerProjectFolder(projects, { name: 'Tmp', path: other })).toEqual({ ...first, existing: true })
      expect(first.rootPath).toBe(real)
    })
  })
})
