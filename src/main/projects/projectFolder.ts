import { existsSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { Project } from '@shared/types'
import type { ProjectStore } from './ProjectStore'

export function expandTilde(p: string, homeDir: string, platform = process.platform): string {
  if (p === '~') return homeDir
  if (p.startsWith('~/') || (platform === 'win32' && p.startsWith('~\\'))) return homeDir + p.slice(1)
  return p
}

/** The disk questions a project folder check asks. Injected by tests to simulate another platform. */
export interface FolderProbe {
  exists(path: string): boolean
  isDirectory(path: string): boolean
  /** The operating system's own canonical path for something that exists; throws when it does not. */
  realpath(path: string): string
}

const hostDisk: FolderProbe = {
  exists: existsSync,
  isDirectory: (path) => statSync(path).isDirectory(),
  realpath: (path) => realpathSync.native(path)
}

export interface ProjectFolderOptions {
  homeDir?: string
  platform?: NodeJS.Platform
  probe?: FolderProbe
  /** register_project only: refuse a path that is not absolute on this machine once `~` is expanded.
   *  The app's New project button leaves it off and keeps accepting what it always accepted. */
  requireAbsolute?: boolean
}

/**
 * The one check behind both ways to register a project (the New project button and the
 * register_project control-plane tool): trim, expand `~`, the folder must exist and be a folder.
 * Returns the spelling the disk was asked about and refusals name; nothing is ever created.
 * Windows, both callers: the platform's normal form (win32.resolve: backslashes, no trailing
 * separator or dot segments, drive letter as given), since `~/x` expands to a mixed-separator path;
 * Win32 itself collapses `..` lexically before it touches the disk, so this agrees with the OS.
 * POSIX, both callers: the path as given. Nothing collapses `..` lexically there: after a link,
 * `a/link/..` is the link target's parent, not `a`. register_project then stores the canonical path.
 */
export function resolveProjectFolder(rawPath: string, opts: ProjectFolderOptions = {}): string {
  const platform = opts.platform ?? process.platform
  const expanded = expandTilde(rawPath.trim(), opts.homeDir ?? homedir(), platform)
  if (opts.requireAbsolute) refuseNonAbsolute(expanded, platform)
  const root = checkedSpelling(expanded, platform)
  const probe = opts.probe ?? hostDisk
  if (!probe.exists(root)) throw new Error(`Folder not found: ${root}`)
  if (!probe.isDirectory(root)) throw new Error(`Not a folder: ${root}`)
  return root
}

function checkedSpelling(path: string, platform: NodeJS.Platform): string {
  // A blank path stays blank (and is refused as not found): resolving it would name the app's working folder.
  if (!path || platform !== 'win32') return path
  return win32.resolve(path)
}

function refuseNonAbsolute(root: string, platform: NodeJS.Platform): void {
  if (!root) throw new Error('A folder path is required.')
  if (platform === 'win32') {
    // \\?\ and \\.\ (either slash) bypass Windows path rules; refuse them rather than try to equate them.
    if (/^[\\/]{2}[?.][\\/]/.test(root))
      throw new Error(`Device path forms are not accepted: ${root}. Give the ordinary path, such as C:\\work\\repo.`)
    if (/^[\\/]{2}[^\\/]+[\\/]?$/.test(root))
      throw new Error(`UNC path has no share name: ${root}. Give the share too, such as \\\\server\\share\\repo.`)
    if (isAbsoluteHere(root, platform)) return
    if (win32.isAbsolute(root))
      throw new Error(`Path has no drive letter: ${root}. Give the full path, such as C:\\work\\repo.`)
  } else if (isAbsoluteHere(root, platform)) return
  throw new Error(`Not an absolute path on this machine: ${root}. Give a full path, or one that starts with ~.`)
}

/** Absolute on this platform. Node calls `\work` absolute on Windows, but Windows resolves it against
 *  the current drive (as in pathRepair.ts), so a drive or UNC root is required there. */
function isAbsoluteHere(path: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return win32.isAbsolute(path) && win32.parse(path).root.length > 1
  return posix.isAbsolute(path)
}

/**
 * Two spellings name the same project folder when their keys match (no disk call). Windows:
 * win32.resolve lower-cased, so case, either slash, a trailing separator and `.` and `..` segments
 * do not matter, as for Win32 itself. POSIX: repeated slashes, `.` segments and a trailing slash are
 * dropped and case is kept; every `..` is kept as written (not posix.resolve, not posix.normalize),
 * since after a link it names another folder. A relative path stays relative.
 */
export function projectFolderKey(root: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return win32.resolve(root).toLowerCase()
  const segments = root.split('/').filter((segment) => segment !== '' && segment !== '.')
  return root.startsWith('/') ? `/${segments.join('/')}` : segments.join('/')
}

/**
 * A folder's identity: the canonical path the OS reports when it exists, so case on a case-insensitive
 * volume, symlinks and junctions, 8.3 short names and NFC/NFD names all name one folder; for a folder
 * that no longer exists, its textual key.
 */
export function folderIdentity(path: string, opts: Pick<ProjectFolderOptions, 'platform' | 'probe'> = {}): string {
  const probe = opts.probe ?? hostDisk
  let canonical = path
  try {
    canonical = probe.realpath(path)
  } catch {
    // Gone or unreadable: compare it as spelled.
  }
  return projectFolderKey(canonical, opts.platform ?? process.platform)
}

/**
 * The registered project whose folder is `folder`. A stored row that is not an absolute path here (the
 * button once accepted relative paths) never matches: it would be resolved against the app's working
 * folder. Two passes, so matching never blocks the main process on a dead network share:
 *  1. textual keys against the input as given and as canonicalised (the input must exist anyway); no
 *     disk call on any stored row, so the common case (the same spelling) answers at once;
 *  2. only when pass 1 found nothing: each stored row by its canonical path, except a row on a network
 *     location, which compares by its textual key only (already done in pass 1).
 * Within the pass that answers, the OLDEST row wins (creation time, then id), so reordering the sidebar
 * never changes the answer when the button left duplicates.
 */
export function findProjectByFolder(
  projects: Project[],
  folder: string,
  opts: Pick<ProjectFolderOptions, 'platform' | 'probe'> = {}
): Project | undefined {
  const platform = opts.platform ?? process.platform
  const rows = projects.filter((p) => isAbsoluteHere(p.rootPath, platform))
  const canonical = folderIdentity(folder, opts)
  const inputKeys = new Set([projectFolderKey(folder, platform), canonical])
  const textual = rows.filter((p) => inputKeys.has(projectFolderKey(p.rootPath, platform)))
  if (textual.length) return oldest(textual)
  return oldest(
    rows.filter(
      (p) =>
        !onNetworkLocation(projectFolderKey(p.rootPath, platform), platform) &&
        folderIdentity(p.rootPath, opts) === canonical
    )
  )
}

function oldest(rows: Project[]): Project | undefined {
  return [...rows].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
}

/** Where a realpath could wait on a network, read from a folder KEY (so //Volumes and /./Volumes count too):
 *  a UNC path on Windows; under /Volumes or /Network on macOS (any case: the volume folds it); under /mnt or
 *  /media elsewhere. Trade-off: a local disk mounted under /Volumes is treated the same, so a row there
 *  matches only by its spelling. A stored mapped drive letter (Z:\) is still canonicalised: it cannot be
 *  told from a local disk without asking the disk (a known limit). */
function onNetworkLocation(key: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') return /^[\\/]{2}/.test(key)
  if (platform === 'darwin') return /^\/(volumes|network)(\/|$)/i.test(key)
  return /^\/(mnt|media)(\/|$)/.test(key)
}

export const PROJECT_NAME_MAX = 80

/** Folders a project must not collide with. Passed in by the caller: the seam reads no env and no Electron. */
export interface ReservedFolders {
  /** Vibechemy's runtime folder (settings, briefs, worker checkouts); default `<home>/.vibechemy`. */
  runtimeDir?: string
  /** The data folder (Electron userData) of every Vibechemy identity on this machine; none checked when absent. */
  dataDirs?: string[]
}

export type RegisterProjectOptions = Omit<ProjectFolderOptions, 'requireAbsolute'> & ReservedFolders

/** register_project only: refuse the home folder, a filesystem root, and anything inside Vibechemy's
 *  runtime or data folder, compared by folder identity so a link or another spelling cannot slip past. */
function refuseReserved(rootPath: string, opts: RegisterProjectOptions): void {
  const platform = opts.platform ?? process.platform
  // macOS: the same folder also answers under /System/Volumes/Data and realpath keeps that prefix, which
  // would slip past the checks below and register a folder twice. Refused, not equated (like \\?\ on Windows).
  const dataVolume = platform === 'darwin' ? /^\/system\/volumes\/data(?=\/|$)/i.exec(rootPath) : null
  if (dataVolume)
    throw new Error(
      `This path goes through /System/Volumes/Data, the macOS data volume: ${rootPath}. Give the ordinary path instead: ${rootPath.slice(dataVolume[0].length) || '/'}`
    )
  const paths = platform === 'win32' ? win32 : posix
  const key = folderIdentity(rootPath, opts)
  if (key === projectFolderKey(paths.parse(rootPath).root, platform))
    throw new Error(`A filesystem root cannot be a project: ${rootPath}. Register a folder inside it instead.`)
  const home = opts.homeDir ?? homedir()
  if (key === folderIdentity(home, opts))
    throw new Error(
      `This is the home folder (${home}). Vibechemy keeps its own files there, so a project there would collide with them. Register a folder inside it instead.`
    )
  const inside = (dir: string): boolean => {
    const parent = folderIdentity(dir, opts)
    return key === parent || key.startsWith(parent.endsWith(paths.sep) ? parent : parent + paths.sep)
  }
  const runtime = opts.runtimeDir ?? paths.join(home, '.vibechemy')
  if (inside(runtime))
    throw new Error(
      `This folder is inside Vibechemy's runtime folder (${runtime}), which holds its settings and worker checkouts. Register the project's own folder instead.`
    )
  for (const data of opts.dataDirs ?? [])
    if (inside(data))
      throw new Error(
        `This folder is inside Vibechemy's data folder (${data}). Register the project's own folder instead.`
      )
}

export interface RegisteredProject {
  id: string
  name: string
  rootPath: string
  /** True when the folder was already registered: that project is returned and nothing is created. */
  existing: boolean
}

/** register_project's rules on top of the shared folder check: a 1-80 character name, an absolute
 *  path on this machine, no folder that collides with Vibechemy, and one project per real folder.
 *  Stores the folder's canonical path. */
export function registerProjectFolder(
  store: Pick<ProjectStore, 'listProjects' | 'createProject'>,
  input: { name: string; path: string },
  opts: RegisterProjectOptions = {}
): RegisteredProject {
  const name = input.name.trim()
  if (!name) throw new Error('Project name is empty.')
  // Names reach agent briefs as text: no C0/C1 controls, DEL or Unicode line breaks.
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name))
    throw new Error('Project name cannot contain control characters or line breaks.')
  const length = [...name].length
  if (length > PROJECT_NAME_MAX)
    throw new Error(`Project name is ${length} characters; the limit is ${PROJECT_NAME_MAX}.`)
  const resolved = resolveProjectFolder(input.path, { ...opts, requireAbsolute: true })
  const rootPath = (opts.probe ?? hostDisk).realpath(resolved)
  refuseReserved(rootPath, opts)
  // The path as the caller gave it, as spawn_worker passes its cwd, so both pick the same row.
  const found = findProjectByFolder(store.listProjects(), resolved, opts)
  if (found) return { id: found.id, name: found.name, rootPath: found.rootPath, existing: true }
  const created = store.createProject(name, rootPath)
  return { id: created.id, name: created.name, rootPath: created.rootPath, existing: false }
}
