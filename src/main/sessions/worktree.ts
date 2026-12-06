import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync, existsSync, readFileSync, lstatSync } from 'node:fs'
import { symlink, access, lstat, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join, resolve, sep, win32 } from 'node:path'
import { ensureExcluded } from '../git/localExclude'
import { stripManagedBlock } from '../memory/projection'
import { launcherLineTooLong, launcherRefusedCharacter, windowsArguments } from '@shared/launch/windowsLauncher'
import type { CheckCommand } from '@shared/checks'

const runFile = promisify(execFile)
const pexec = (file: string, args: string[]): Promise<{ stdout: string; stderr: string }> =>
  runFile(file, args, { windowsHide: true, encoding: 'utf8' })

// The native context files the app projects its managed block into. A worktree whose ONLY
// change is that block must NOT read as dirty (task #7: born-dirty worktrees blocked
// auto-discard, and — worse — merge's pre-capture was committing the block into history).
const NATIVE_CONTEXT_FILES = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'])
// These tracked, locally-maintained files are the canonical checkout's live source of truth.
// Workers never own or capture them, even if an older worktree predates ContextProvider's
// shared info/exclude setup and they appear in porcelain status.
const CONVENTION_FILES = new Set([
  '.vibechemy/MEMORY.md',
  '.vibechemy/LEARNINGS.md',
  '.vibechemy/SHIPLOG.md'
])
// Scoped learnings live one file per scope — the whole directory (incl. the SCOPES.md registry)
// is convention-owned for the same reason: an isolated worker's edits here must never be
// captured into a merge commit (learnings flow through note_learning at the origin root).
const CONVENTION_PREFIXES = ['.vibechemy/learnings/']
const isConventionPath = (p: string): boolean =>
  CONVENTION_FILES.has(p) || CONVENTION_PREFIXES.some((pre) => p.startsWith(pre))

interface WorktreeChange {
  /** The current/destination path used to decide whether this change is real work. */
  path: string
  /** Every literal path Git needs in order to capture this entry, including rename sources. */
  pathspecs: string[]
  /** Paths whose unstaged state still needs adding; empty when the index already has it all. */
  stagePathspecs: string[]
}

interface ClassifiedWorktreeChanges {
  real: WorktreeChange[]
  noise: WorktreeChange[]
}

/** Decode the C-style quoting used by non-z porcelain output. */
function decodePorcelainPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw
  const escapes: Record<string, string> = {
    a: '\x07',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '\\': '\\',
    '"': '"'
  }
  let decoded = ''
  for (let i = 1; i < raw.length - 1; i += 1) {
    if (raw[i] !== '\\') {
      decoded += raw[i]
      continue
    }
    const next = raw[++i]
    if (/[0-7]/.test(next)) {
      let octal = next
      while (octal.length < 3 && /[0-7]/.test(raw[i + 1] ?? '')) octal += raw[++i]
      decoded += String.fromCharCode(Number.parseInt(octal, 8))
    } else {
      decoded += escapes[next] ?? next
    }
  }
  return decoded
}

/** Find the rename separator outside quoted paths (for example `a -> b`). */
function renameSeparator(pathColumn: string): number {
  let quoted = false
  let escaped = false
  for (let i = 0; i <= pathColumn.length - 4; i += 1) {
    const char = pathColumn[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\' && quoted) {
      escaped = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && pathColumn.startsWith(' -> ', i)) return i
  }
  return -1
}

/** Porcelain path column (col 4+), retaining both sides of a rename. */
function porcelainPaths(line: string): string[] {
  const pathColumn = line.slice(3)
  const separator = renameSeparator(pathColumn)
  if (separator === -1) return [decodePorcelainPath(pathColumn)]
  return [decodePorcelainPath(pathColumn.slice(0, separator)), decodePorcelainPath(pathColumn.slice(separator + 4))]
}

/** True only when a context file's USER content (managed block stripped) differs from HEAD —
 *  i.e. the agent really edited it, not just the app's projection. */
async function contextFileHasRealChange(worktreePath: string, file: string): Promise<boolean> {
  const target = join(worktreePath, file)
  const userNow = stripManagedBlock(existsSync(target) ? readFileSync(target, 'utf8') : '').trim()
  let committed = ''
  try {
    const { stdout } = await pexec('git', ['-C', worktreePath, 'show', `HEAD:${file}`])
    committed = stripManagedBlock(stdout).trim()
  } catch {
    committed = '' // file not in HEAD (the app created it fresh in this worktree)
  }
  return userNow !== committed
}

/**
 * One source of truth for worktree dirt and pre-merge capture. Walk porcelain once and
 * classify every entry as real agent work or the app's projection/convention noise.
 */
async function classifyWorktreeChanges(worktreePath: string): Promise<ClassifiedWorktreeChanges> {
  const { stdout } = await pexec('git', [
    '-C',
    worktreePath,
    '-c',
    'core.quotePath=false',
    'status',
    '--porcelain',
    '--untracked-files=all'
  ])
  // NB: never .trim() the whole output — porcelain status codes are position-sensitive
  // (col 0-1 = X/Y, path at col 3), so trimming eats the first line's leading space.
  const lines = stdout.split('\n').filter((line) => line.trim().length > 0)
  const classified: ClassifiedWorktreeChanges = { real: [], noise: [] }
  for (const line of lines) {
    const pathspecs = porcelainPaths(line)
    const path = pathspecs[pathspecs.length - 1]
    const indexStatus = line[0]
    const worktreeStatus = line[1]
    // A fully staged entry needs no add. For a staged rename with further destination edits,
    // re-add only the destination: its removed source no longer matches the current index.
    const stagePathspecs =
      worktreeStatus === ' '
        ? []
        : (indexStatus === 'R' || indexStatus === 'C') && pathspecs.length > 1
          ? [path]
          : pathspecs
    const change = { path, pathspecs, stagePathspecs }
    if (pathspecs.some(isConventionPath)) {
      classified.noise.push(change)
    } else if (NATIVE_CONTEXT_FILES.has(path) && !(await contextFileHasRealChange(worktreePath, path))) {
      classified.noise.push(change)
    } else {
      classified.real.push(change)
    }
  }
  return classified
}

/**
 * On macOS, os.tmpdir() returns a symlinked path like `/tmp/...` while git
 * always resolves symlinks and stores the canonical form `/private/tmp/...`.
 * Normalize a git-reported path back to the form that Node callers expect.
 */
export function worktreePathKey(path: string, platform = process.platform): string {
  return platform === 'win32' ? win32.resolve(path).toLowerCase() : path
}

export function worktreeContains(parent: string, child: string, platform = process.platform, strict = false): boolean {
  const base = worktreePathKey(parent, platform)
  const target = worktreePathKey(child, platform)
  if (strict && platform !== 'win32') return target.startsWith(base + sep)
  if (base === target) return !strict
  const separator = platform === 'win32' ? win32.sep : sep
  return target.startsWith(base.endsWith(separator) ? base : base + separator)
}

export function normalizeWorktreePath(p: string, platform = process.platform): string {
  if (platform === 'win32') return win32.resolve(p)
  try {
    const td = tmpdir()
    const realTd = realpathSync(td)
    if (realTd !== td && p.startsWith(realTd + '/')) {
      return td + p.slice(realTd.length)
    }
  } catch {
    /* ignore — best-effort normalization */
  }
  return p
}

/** True if `dir` is inside a git work tree. */
export async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const { stdout } = await pexec('git', ['-C', dir, 'rev-parse', '--is-inside-work-tree'])
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

/** Current commit SHA at `dir` — used as the base for new worktrees. */
export async function currentRef(dir: string): Promise<string> {
  const { stdout } = await pexec('git', ['-C', dir, 'rev-parse', 'HEAD'])
  return stdout.trim()
}

/** Create a worktree at `worktreePath` on a NEW branch `branch`, based on `baseRef`. */
export async function addWorktree(
  repoDir: string,
  worktreePath: string,
  branch: string,
  baseRef: string
): Promise<void> {
  await pexec('git', ['-C', repoDir, 'worktree', 'add', '-b', branch, worktreePath, baseRef])
}

export interface WorktreeInfo {
  path: string
  branch: string
}

/** List worktrees of the repo (porcelain). Branch is the short name; detached ones are skipped. */
export async function listWorktrees(repoDir: string): Promise<WorktreeInfo[]> {
  try {
    const { stdout } = await pexec('git', ['-C', repoDir, 'worktree', 'list', '--porcelain'])
    const out: WorktreeInfo[] = []
    let path = ''
    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        path = normalizeWorktreePath(line.slice('worktree '.length).trim())
      } else if (line.startsWith('branch ') && path) {
        out.push({
          path,
          branch: line
            .slice('branch '.length)
            .trim()
            .replace(/^refs\/heads\//, '')
        })
        path = ''
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * Remove a worktree, discarding uncommitted changes when forced. If git has already deregistered
 * the worktree or cannot remove a leftover entry, prune stale registrations and remove the
 * directory directly. A linked node_modules is unlinked without following it.
 *
 * Both discard and post-merge cleanup must protect the original project. Refuse the repository and
 * its ancestors before any removal. Allow direct removal only strictly inside the managed worktrees
 * directory. Elsewhere, propagate a failed git worktree remove so the caller can recover the
 * leftover folder.
 *
 * Canonical path checks cannot protect against a concurrent same-user replacement of an ancestor
 * after the check. Closing that race requires descriptor-relative deletion or a different deletion
 * design.
 */
export const MANAGED_WORKTREES_DIR = join(homedir(), '.vibechemy', 'worktrees')

export async function removeWorktree(
  repoDir: string,
  worktreePath: string,
  force = true,
  managedDir: string = MANAGED_WORKTREES_DIR
): Promise<void> {
  const target = resolve(worktreePath)
  const canonical = (p: string): string => (existsSync(p) ? realpathSync(p) : resolve(p))
  const repoRoot = canonical(repoDir)
  const resolvedTarget = canonical(target)
  if (worktreeContains(target, resolve(repoDir)) || worktreeContains(resolvedTarget, repoRoot)) {
    throw new Error(`refusing to remove worktree: "${worktreePath}" is the repository root or an ancestor`)
  }
  if (existsSync(target) && lstatSync(target).isSymbolicLink())
    throw new Error(`refusing to remove worktree: "${worktreePath}" is a symlink`)
  const args = ['-C', repoDir, 'worktree', 'remove']
  if (force) args.push('--force')
  args.push('--', target)
  try {
    await pexec('git', args)
  } catch {
    await pexec('git', ['-C', repoDir, 'worktree', 'prune']).catch(() => {})
    const managedRoot = canonical(managedDir)
    const currentTarget = canonical(target)
    if (
      !worktreeContains(resolve(managedDir), target, process.platform, true) ||
      !worktreeContains(managedRoot, currentTarget, process.platform, true) ||
      worktreePathKey(currentTarget) !== worktreePathKey(resolvedTarget) ||
      worktreeContains(currentTarget, canonical(repoDir))
    ) {
      throw new Error(
        `refusing raw delete of "${worktreePath}": git does not register it as a worktree and it ` +
          `is outside the managed worktrees dir (${managedDir}) — will not rm an unmanaged path`
      )
    }
    // Use the checked canonical path; the concurrent-ancestor custody limit above still applies.
    if (existsSync(currentTarget)) await rm(currentTarget, { recursive: true, force: true })
  }
}

/** True if the worktree has any uncommitted changes (modified, staged, or untracked). */
export async function isWorktreeDirty(worktreePath: string): Promise<boolean> {
  return (await classifyWorktreeChanges(worktreePath)).real.length > 0
}

/**
 * Commit all real agent work currently in the worktree onto its branch, while leaving the app's
 * projection and convention files untouched. Returns false when there is nothing real to
 * capture. Uses an explicit identity so it never fails on missing git config.
 */
export async function commitAll(worktreePath: string, message: string): Promise<boolean> {
  const { real } = await classifyWorktreeChanges(worktreePath)
  const paths = [...new Set(real.flatMap((change) => change.pathspecs))]
  if (paths.length === 0) return false

  // Literal pathspecs keep filenames beginning with Git pathspec magic from changing scope.
  const stagePaths = [...new Set(real.flatMap((change) => change.stagePathspecs))]
  if (stagePaths.length > 0) {
    await pexec('git', ['--literal-pathspecs', '-C', worktreePath, 'add', '-A', '--', ...stagePaths])
  }
  // --only is load-bearing: convention noise may already be staged, and must not hitch a ride.
  await pexec('git', [
    '--literal-pathspecs',
    '-C',
    worktreePath,
    '-c',
    'user.email=vibechemy@local',
    '-c',
    'user.name=Vibechemy',
    'commit',
    '--only',
    '-m',
    message,
    '--',
    ...paths
  ])
  return true
}

/** The repo's current branch name (the target a merge folds into). */
export async function currentBranch(repoDir: string): Promise<string> {
  const { stdout } = await pexec('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'])
  return stdout.trim()
}

/** Force-delete a local branch (used after a merge, or to discard a worker). */
export async function pruneBranch(repoDir: string, branch: string): Promise<void> {
  await pexec('git', ['-C', repoDir, 'branch', '-D', branch])
}

export type NodeModulesProvisionMode = 'clone' | 'symlink'

export interface NodeModulesProvisionResult {
  mode: NodeModulesProvisionMode
}

export type NodeModulesCloneRunner = (source: string, destination: string) => Promise<void>

const cloneNodeModules: NodeModulesCloneRunner = async (source, destination) => {
  await pexec('cp', ['-Rc', source, destination])
}

/**
 * Symlink the repo's node_modules into a fresh worktree so isolated workers can
 * build/test immediately. Best-effort: no-op if the repo has no node_modules or
 * the worktree already has one. Never throws.
 */
export async function linkNodeModules(repoDir: string, worktreePath: string): Promise<void> {
  const src = join(repoDir, 'node_modules')
  const dest = join(worktreePath, 'node_modules')
  try {
    await access(src) // repo has deps to link?
  } catch {
    return // nothing to link
  }
  // Provisioned node_modules is always an app-created build artifact, whether it is an independent
  // directory clone or this shared symlink fallback. A project's directory-only `node_modules/`
  // gitignore matches the clone, but not the symlink. Keep the bare local exclude for both modes:
  // it is required to stop a fallback symlink entering a merge-capture commit and is harmless
  // defense-in-depth for a clone. Run before the artifact exists, and on every provision/link
  // (covering older worktrees), since ensureExcluded is idempotent.
  await ensureExcluded(worktreePath, ['node_modules'])
  try {
    await access(dest) // worktree already has node_modules?
    return
  } catch {
    /* dest absent → create the link below */
  }
  try {
    await symlink(src, dest, 'dir') // 'dir' is required on Windows; ignored elsewhere
  } catch {
    /* best-effort: leave the worktree without a link rather than fail the spawn */
  }
}

/**
 * Give an isolated worktree its own node_modules using an APFS copy-on-write clone.
 *
 * If clonefile is unavailable or the clone fails for any other reason, retain the
 * legacy shared symlink behavior and report that mode to the caller. No source
 * node_modules means no provisioning and therefore no mode. Never throws.
 */
export async function provisionNodeModules(
  repoDir: string,
  worktreePath: string,
  cloneRunner: NodeModulesCloneRunner = cloneNodeModules
): Promise<NodeModulesProvisionResult | undefined> {
  const src = join(repoDir, 'node_modules')
  const dest = join(worktreePath, 'node_modules')
  try {
    await access(src)
  } catch {
    return undefined
  }

  await ensureExcluded(worktreePath, ['node_modules'])

  try {
    const existing = await lstat(dest)
    return { mode: existing.isSymbolicLink() ? 'symlink' : 'clone' }
  } catch {
    /* dest absent or unreadable → attempt a fresh clone below */
  }

  try {
    await cloneRunner(src, dest)
    return { mode: 'clone' }
  } catch {
    // cp may leave a partial directory behind. Remove only this fresh destination so
    // linkNodeModules does not mistake it for a completed provision and skip fallback.
    await rm(dest, { recursive: true, force: true }).catch(() => {})
    await linkNodeModules(repoDir, worktreePath)
    return { mode: 'symlink' }
  }
}

export interface MergeOutcome {
  ok: boolean
  conflict: boolean
  message: string
}

/**
 * Run a shell command inside a worktree (used by the control plane's `run_check`
 * so an orchestrator can build/test a worker before merging). Resolves with the
 * exit code and tail-capped combined output — never rejects on a non-zero exit.
 */
export async function runInWorktree(
  cwd: string,
  command: string | CheckCommand,
  timeoutMs = 120000,
  platform = process.platform,
  run: (
    file: string,
    args: string[],
    options: ExecFileOptionsWithStringEncoding
  ) => Promise<{ stdout: string; stderr: string }> = runFile
): Promise<{ exitCode: number; output: string }> {
  const cap = (s: string): string => s.slice(-8000)
  try {
    // Operator-owned recipes retain shell syntax; agent-supplied checks arrive as vetted argv.
    let invocation: string[]
    if (platform === 'win32') {
      // Node owns the platform shell. Keep vetted argv boundaries when it invokes a .cmd shim.
      if (Array.isArray(command) && command.some((arg) => launcherRefusedCharacter(arg)))
        return { exitCode: 1, output: 'A check argument cannot be passed literally through the Windows shell.' }
      const line = typeof command === 'string' ? command : windowsArguments(command)
      if (Array.isArray(command) && launcherLineTooLong(line))
        return { exitCode: 1, output: 'The quoted check command is too long for the Windows shell.' }
      invocation = [line]
    } else {
      invocation = typeof command === 'string' ? ['sh', '-c', command] : command
    }
    const [bin, ...args] = invocation
    const { stdout, stderr } = await run(bin, args, {
      encoding: 'utf8',
      windowsHide: true,
      shell: platform === 'win32',
      cwd,
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024
    })
    return { exitCode: 0, output: cap(stdout + stderr) }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string }
    const out = cap((e.stdout ?? '') + (e.stderr ?? '')) || e.message || ''
    return { exitCode: typeof e.code === 'number' ? e.code : 1, output: out }
  }
}

/** Diff of what `branch` added since it diverged from the repo's current HEAD. */
export async function diffBranch(repoDir: string, branch: string): Promise<{ diff: string; files: number }> {
  const { stdout: diff } = await pexec('git', ['-C', repoDir, 'diff', `HEAD...${branch}`])
  const { stdout: names } = await pexec('git', ['-C', repoDir, 'diff', '--name-only', `HEAD...${branch}`])
  const files = names
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean).length
  return { diff, files }
}

/**
 * Merge `branch` into the repo's current branch (fast-forward when possible,
 * a merge commit otherwise). On ANY failure (conflict, dirty tree, etc.) abort
 * so the repo is left exactly as it was, and report. Never throws on conflict.
 */
export async function mergeBranch(repoDir: string, branch: string): Promise<MergeOutcome> {
  try {
    await pexec('git', ['-C', repoDir, 'merge', '--no-edit', branch])
    return { ok: true, conflict: false, message: 'Merged.' }
  } catch (err) {
    // Distinguish a REAL conflict (a merge started, then hit conflicts → MERGE_HEAD
    // exists) from other failures (dirty tree, bad ref, detached HEAD) which the merge
    // refuses before starting. They need different user guidance.
    let conflict = false
    try {
      await pexec('git', ['-C', repoDir, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'])
      conflict = true
    } catch {
      /* no merge in progress → not a conflict */
    }
    if (conflict) {
      try {
        await pexec('git', ['-C', repoDir, 'merge', '--abort'])
      } catch {
        /* best-effort — leave nothing half-merged */
      }
    }
    const e = err as { stderr?: string; message?: string }
    const message = conflict
      ? 'Merge conflict — aborted, repo left clean. Resolve manually.'
      : (e.stderr || e.message || 'merge failed').trim()
    return { ok: false, conflict, message }
  }
}
