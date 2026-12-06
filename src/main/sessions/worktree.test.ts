import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  mkdirSync,
  lstatSync,
  readdirSync,
  renameSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import {
  isGitRepo,
  currentRef,
  addWorktree,
  listWorktrees,
  removeWorktree,
  linkNodeModules,
  provisionNodeModules,
  pruneBranch,
  currentBranch,
  diffBranch,
  mergeBranch,
  runInWorktree,
  isWorktreeDirty,
  commitAll
} from './worktree'
import { mergeManagedBlock } from '../memory/projection'

let repo: string
let nonRepo: string
let wt: string

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'mc-repo-'))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t'])
  execFileSync('git', ['-C', repo, 'config', 'user.name', 't'])
  writeFileSync(join(repo, 'a.txt'), 'hi')
  execFileSync('git', ['-C', repo, 'add', '-A'])
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'init'])
  nonRepo = mkdtempSync(join(tmpdir(), 'mc-nonrepo-'))
  wt = join(tmpdir(), `mc-wt-${process.pid}-${Date.now()}`)
})
afterEach(() => {
  for (const d of [repo, nonRepo, wt]) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('worktree helpers (integration, real git)', () => {
  it('refuses a worktree directory that is itself a symlink', async () => {
    const managed = join(nonRepo, 'managed')
    const kept = join(managed, 'kept')
    mkdirSync(kept, { recursive: true })
    writeFileSync(join(kept, 'keep'), 'KEEP')
    symlinkSync(kept, join(managed, 'alias'))
    await expect(removeWorktree(repo, join(managed, 'alias'), true, managed)).rejects.toThrow(/symlink/)
    expect(readFileSync(join(kept, 'keep'), 'utf8')).toBe('KEEP')
  })

  it('refuses a managed path whose symlinked parent resolves to the repository root', async () => {
    const managed = join(nonRepo, 'managed')
    mkdirSync(managed)
    symlinkSync(tmpdir(), join(managed, 'escape'))
    const target = join(managed, 'escape', basename(repo))
    const error = await removeWorktree(repo, target, true, managed).catch((err: Error) => err)
    expect(existsSync(join(repo, 'a.txt'))).toBe(true)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toMatch(/repository root/)
  })

  it('refuses raw removal through a symlinked parent outside the managed root', async () => {
    const managed = join(nonRepo, 'managed')
    const outside = join(nonRepo, 'outside')
    mkdirSync(managed)
    mkdirSync(join(outside, 'victim'), { recursive: true })
    writeFileSync(join(outside, 'victim', 'keep'), 'KEEP')
    symlinkSync(outside, join(managed, 'escape'))
    await expect(removeWorktree(repo, join(managed, 'escape', 'victim'), true, managed)).rejects.toThrow(/managed/)
    expect(readFileSync(join(outside, 'victim', 'keep'), 'utf8')).toBe('KEEP')
  })

  it('detects a git repo vs a non-repo', async () => {
    expect(await isGitRepo(repo)).toBe(true)
    expect(await isGitRepo(nonRepo)).toBe(false)
  })

  it('returns the current commit SHA', async () => {
    const ref = await currentRef(repo)
    expect(ref).toMatch(/^[0-9a-f]{7,40}$/)
  })

  it('creates, lists, and removes a worktree on a new branch', async () => {
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/test-1', base)
    expect(existsSync(join(wt, 'a.txt'))).toBe(true) // worktree is a real checkout
    const list = await listWorktrees(repo)
    expect(list.some((w) => w.path === wt && w.branch === 'vc/test-1')).toBe(true)
    await removeWorktree(repo, wt)
    expect(existsSync(wt)).toBe(false)
  })

  it('self-heals an ORPHANED worktree: removes the dir even when git no longer registers it', async () => {
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/orphan-1', base)
    expect(existsSync(wt)).toBe(true)
    // Orphan it exactly like the real "can't discard" bug: delete git's worktree admin
    // entry so the dir survives on disk but `git worktree remove` refuses ("not a working
    // tree"). Sanity-check that git really does refuse before asserting the self-heal.
    const admin = readdirSync(join(repo, '.git', 'worktrees'))
    expect(admin.length).toBe(1)
    rmSync(join(repo, '.git', 'worktrees', admin[0]), { recursive: true, force: true })
    expect(() => execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', wt])).toThrow()
    // Use the scratch directory as the managed worktree root. The prune and direct-remove fallback
    // is allowed only inside that root and must remove the orphan without throwing.
    await removeWorktree(repo, wt, true, tmpdir())
    expect(existsSync(wt)).toBe(false)
  })
})

describe('linkNodeModules', () => {
  it('symlinks the repo node_modules into a worktree that lacks one', async () => {
    mkdirSync(join(repo, 'node_modules'))
    writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'dep')
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/nm-1', base)
    await linkNodeModules(repo, wt)
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(wt, 'node_modules', 'marker.txt'))).toBe(true)
  })

  it('is a no-op when the repo has no node_modules (does not throw)', async () => {
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/nm-2', base)
    await linkNodeModules(repo, wt) // must not throw
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)
  })
})

describe('provisionNodeModules', () => {
  const seedNodeModules = (): Buffer => {
    const nativeBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0xff])
    mkdirSync(join(repo, 'node_modules', 'native-addon', 'build', 'Release'), { recursive: true })
    writeFileSync(join(repo, 'node_modules', 'marker.txt'), 'origin')
    writeFileSync(join(repo, 'node_modules', 'native-addon', 'build', 'Release', 'addon.node'), nativeBytes)
    return nativeBytes
  }

  const addNodeModulesGitignore = (): void => {
    writeFileSync(join(repo, '.gitignore'), 'node_modules/\n')
    execFileSync('git', ['-C', repo, 'add', '.gitignore'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'ignore dependencies'])
  }

  // Needs APFS copy-on-write cloning.
  it.skipIf(process.platform === 'win32')('uses an APFS clone whose writes are isolated and whose native module bytes stay intact', async () => {
    const nativeBytes = seedNodeModules()
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/nm-clone', base)

    expect(await provisionNodeModules(repo, wt)).toEqual({ mode: 'clone' })
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(wt, 'node_modules', 'native-addon', 'build', 'Release', 'addon.node'))).toEqual(
      nativeBytes
    )

    writeFileSync(join(wt, 'node_modules', 'marker.txt'), 'worker')
    writeFileSync(join(wt, 'node_modules', 'worker-only.txt'), 'private')
    expect(readFileSync(join(repo, 'node_modules', 'marker.txt'), 'utf8')).toBe('origin')
    expect(existsSync(join(repo, 'node_modules', 'worker-only.txt'))).toBe(false)
  })

  it('falls back to a shared symlink after any clone failure, including a partial clone', async () => {
    seedNodeModules()
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/nm-fallback', base)
    const failingRunner = async (_source: string, destination: string): Promise<void> => {
      mkdirSync(destination)
      writeFileSync(join(destination, 'partial.txt'), 'incomplete')
      throw new Error('simulated clone failure')
    }

    expect(await provisionNodeModules(repo, wt, failingRunner)).toEqual({ mode: 'symlink' })
    expect(lstatSync(join(wt, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(wt, 'node_modules', 'partial.txt'))).toBe(false)

    writeFileSync(join(wt, 'node_modules', 'shared-write.txt'), 'shared')
    expect(readFileSync(join(repo, 'node_modules', 'shared-write.txt'), 'utf8')).toBe('shared')
  })

  it('is a no-op when the repo has no node_modules', async () => {
    const base = await currentRef(repo)
    await addWorktree(repo, wt, 'vc/nm-none', base)

    expect(await provisionNodeModules(repo, wt)).toBeUndefined()
    expect(existsSync(join(wt, 'node_modules'))).toBe(false)
  })

  for (const { expectedMode, failClone } of [
    { expectedMode: 'clone' as const, failClone: false },
    { expectedMode: 'symlink' as const, failClone: true }
  ]) {
    // Only the clone case requires APFS. The symlink fallback runs on Windows too.
    it.skipIf(process.platform === 'win32' && expectedMode === 'clone')(`merge capture excludes node_modules in '${expectedMode}' mode`, async () => {
      seedNodeModules()
      addNodeModulesGitignore()
      const base = await currentRef(repo)
      await addWorktree(repo, wt, `vc/nm-capture-${expectedMode}`, base)
      const runner = failClone
        ? async (): Promise<void> => {
            throw new Error('simulated clone failure')
          }
        : undefined

      expect(await provisionNodeModules(repo, wt, runner)).toEqual({ mode: expectedMode })
      writeFileSync(join(wt, 'node_modules', 'generated.js'), 'generated')
      writeFileSync(join(wt, 'src.ts'), 'export const captured = true\n')

      const ignoredBy = execFileSync('git', ['-C', wt, 'check-ignore', '-v', 'node_modules'], {
        encoding: 'utf8'
      })
      if (expectedMode === 'clone') {
        expect(ignoredBy).toContain('.gitignore:1:node_modules/')
      } else {
        expect(ignoredBy).toContain('.git/info/exclude')
      }

      expect(await commitAll(wt, 'capture')).toBe(true)
      const captured = execFileSync('git', ['-C', wt, 'show', '--pretty=format:', '--name-only', 'HEAD'], {
        encoding: 'utf8'
      })
        .split('\n')
        .filter(Boolean)
      expect(captured).toEqual(['src.ts'])
      expect(execFileSync('git', ['-C', wt, 'ls-files', 'node_modules'], { encoding: 'utf8' })).toBe('')
    })
  }
})

describe('pruneBranch + currentBranch', () => {
  it('reports the current branch and force-deletes another branch', async () => {
    const cur = await currentBranch(repo)
    expect(cur).toMatch(/\w+/) // e.g. main/master
    const base = await currentRef(repo)
    // create an unmerged branch via a worktree, then remove the worktree and prune the branch
    await addWorktree(repo, wt, 'vc/del-1', base)
    writeFileSync(join(wt, 'b.txt'), 'x')
    execFileSync('git', ['-C', wt, 'add', '-A'])
    execFileSync('git', ['-C', wt, 'commit', '-q', '-m', 'on branch'])
    await removeWorktree(repo, wt)
    await pruneBranch(repo, 'vc/del-1') // must not throw even though unmerged
    const branches = execFileSync('git', ['-C', repo, 'branch', '--list', 'vc/del-1']).toString().trim()
    expect(branches).toBe('')
  })
})

describe('diffBranch + mergeBranch', () => {
  async function branchWithCommit(branch: string, file: string, content: string): Promise<void> {
    const base = await currentRef(repo)
    await addWorktree(repo, wt, branch, base)
    writeFileSync(join(wt, file), content)
    execFileSync('git', ['-C', wt, 'add', '-A'])
    execFileSync('git', ['-C', wt, 'commit', '-q', '-m', `add ${file}`])
  }

  it('diffBranch reports what the branch added since divergence', async () => {
    await branchWithCommit('vc/d-1', 'new.txt', 'hello')
    const { diff, files } = await diffBranch(repo, 'vc/d-1')
    expect(diff).toContain('new.txt')
    expect(diff).toContain('hello')
    expect(files).toBe(1)
  })

  it('fast-forward merge succeeds and brings the branch commit into the repo', async () => {
    await branchWithCommit('vc/ff-1', 'ff.txt', 'data')
    const out = await mergeBranch(repo, 'vc/ff-1')
    expect(out.ok).toBe(true)
    expect(out.conflict).toBe(false)
    expect(existsSync(join(repo, 'ff.txt'))).toBe(true)
  })

  it('divergent non-conflicting merge creates a merge commit', async () => {
    await branchWithCommit('vc/dv-1', 'branchfile.txt', 'b')
    // advance the repo's own branch on a DIFFERENT file → divergence, no conflict
    writeFileSync(join(repo, 'mainfile.txt'), 'm')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'main moves'])
    const out = await mergeBranch(repo, 'vc/dv-1')
    expect(out.ok).toBe(true)
    expect(existsSync(join(repo, 'branchfile.txt'))).toBe(true)
    expect(existsSync(join(repo, 'mainfile.txt'))).toBe(true)
  })

  it('a non-conflict failure (dirty working tree) is reported as conflict:false', async () => {
    await branchWithCommit('vc/dirty-1', 'a.txt', 'from-branch') // branch edits a tracked file
    writeFileSync(join(repo, 'a.txt'), 'uncommitted local change') // make repo's tree dirty on that file
    const out = await mergeBranch(repo, 'vc/dirty-1')
    expect(out.ok).toBe(false)
    expect(out.conflict).toBe(false) // refused before a merge started → not a conflict
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false)
  })

  it('conflicting merge aborts cleanly and leaves the repo with no in-progress merge', async () => {
    await branchWithCommit('vc/cf-1', 'a.txt', 'from-branch') // a.txt already exists at base
    // edit the same file on the repo's branch → conflict
    writeFileSync(join(repo, 'a.txt'), 'from-main')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'main edits a'])
    const out = await mergeBranch(repo, 'vc/cf-1')
    expect(out.ok).toBe(false)
    expect(out.conflict).toBe(true)
    // repo is clean: no in-progress merge, no conflict markers
    const status = execFileSync('git', ['-C', repo, 'status', '--porcelain']).toString().trim()
    expect(status).toBe('')
    expect(existsSync(join(repo, '.git', 'MERGE_HEAD'))).toBe(false)
  })
})

describe('runInWorktree', () => {
  it('returns exit 0 and captures output for a successful command', async () => {
    const { exitCode, output } = await runInWorktree(repo, 'echo HELLO_CHECK')
    expect(exitCode).toBe(0)
    expect(output).toContain('HELLO_CHECK')
  })

  it('returns the nonzero exit code and output for a failing command (no throw)', async () => {
    writeFileSync(join(repo, 'check.cjs'), "console.error('OOPS'); process.exitCode = 7")
    const { exitCode, output } = await runInWorktree(repo, 'node check.cjs')
    expect(exitCode).toBe(7)
    expect(output).toContain('OOPS')
  })
})

describe('isWorktreeDirty — managed context block (task #7)', () => {
  it('is CLEAN when the only change is the app projecting its block into a TRACKED context file', async () => {
    writeFileSync(join(repo, 'CLAUDE.md'), '# My real project notes\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add claude'])
    // The app projects its managed block (born-dirty scenario):
    const projected = mergeManagedBlock('# My real project notes\n', 'auto-generated brief for the agent')
    writeFileSync(join(repo, 'CLAUDE.md'), projected)
    expect(await isWorktreeDirty(repo)).toBe(false)
  })
  it('is CLEAN when the app creates a fresh UNTRACKED context file that is only the block', async () => {
    writeFileSync(join(repo, 'AGENTS.md'), mergeManagedBlock('', 'brief'))
    expect(await isWorktreeDirty(repo)).toBe(false)
  })
  it('is DIRTY when the agent edits real content in the context file', async () => {
    writeFileSync(join(repo, 'CLAUDE.md'), mergeManagedBlock('# notes\n', 'brief'))
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'x'])
    writeFileSync(join(repo, 'CLAUDE.md'), mergeManagedBlock('# notes\nAGENT ADDED THIS\n', 'brief'))
    expect(await isWorktreeDirty(repo)).toBe(true)
  })
  it('is DIRTY when any non-context file changed (real work)', async () => {
    writeFileSync(join(repo, 'AGENTS.md'), mergeManagedBlock('', 'brief'))
    writeFileSync(join(repo, 'src.js'), 'real work')
    expect(await isWorktreeDirty(repo)).toBe(true)
  })

  it('is CLEAN when only the convention-owned memory files changed', async () => {
    mkdirSync(join(repo, '.vibechemy'))
    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Original memory\n')
    writeFileSync(join(repo, '.vibechemy', 'LEARNINGS.md'), '# Original learnings\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add memory'])
    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Worker memory\n')
    writeFileSync(join(repo, '.vibechemy', 'LEARNINGS.md'), '# Worker learnings\n')
    expect(await isWorktreeDirty(repo)).toBe(false)
  })

  it('is CLEAN when only scoped learnings / ship-log convention files changed', async () => {
    mkdirSync(join(repo, '.vibechemy', 'learnings'), { recursive: true })
    writeFileSync(join(repo, '.vibechemy', 'learnings', 'terminal.md'), '# terminal\n')
    writeFileSync(join(repo, '.vibechemy', 'learnings', 'SCOPES.md'), '# scopes\n')
    writeFileSync(join(repo, '.vibechemy', 'SHIPLOG.md'), '# shiplog\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add scoped memory'])
    // modified scoped file, NEW scope file, and a ship-log edit are all convention noise
    writeFileSync(join(repo, '.vibechemy', 'learnings', 'terminal.md'), '# worker edit\n')
    writeFileSync(join(repo, '.vibechemy', 'learnings', 'renderer-ui.md'), '# new scope\n')
    writeFileSync(join(repo, '.vibechemy', 'SHIPLOG.md'), '# worker shiplog\n')
    expect(await isWorktreeDirty(repo)).toBe(false)
    // …but a real file next to them still reads as work
    writeFileSync(join(repo, 'real.ts'), 'export const x = 1\n')
    expect(await isWorktreeDirty(repo)).toBe(true)
  })
})

describe('commitAll — selective real-work capture', () => {
  const changedInHead = (): string[] =>
    execFileSync('git', ['-C', repo, 'show', '--pretty=format:', '--name-only', 'HEAD'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)

  it('excludes a projection-only AGENTS.md while capturing ordinary work', async () => {
    writeFileSync(join(repo, 'AGENTS.md'), '# Operator notes\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add agents'])

    writeFileSync(join(repo, 'AGENTS.md'), mergeManagedBlock('# Operator notes\n', 'projected brief'))
    writeFileSync(join(repo, 'src.ts'), 'export const fixed = true\n')
    execFileSync('git', ['-C', repo, 'add', 'AGENTS.md']) // staged noise must not hitch a ride

    expect(await commitAll(repo, 'capture')).toBe(true)
    expect(changedInHead()).toEqual(['src.ts'])
    expect(readFileSync(join(repo, 'AGENTS.md'), 'utf8')).toContain('projected brief')
    expect(await isWorktreeDirty(repo)).toBe(false)
  })

  it('includes AGENTS.md when the agent changed its user-authored content', async () => {
    writeFileSync(join(repo, 'AGENTS.md'), mergeManagedBlock('# Operator notes\n', 'old brief'))
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add agents'])

    writeFileSync(
      join(repo, 'AGENTS.md'),
      mergeManagedBlock('# Operator notes\nAgent added this\n', 'new projected brief')
    )

    expect(await commitAll(repo, 'capture')).toBe(true)
    expect(changedInHead()).toEqual(['AGENTS.md'])
    expect(execFileSync('git', ['-C', repo, 'show', 'HEAD:AGENTS.md'], { encoding: 'utf8' })).toContain(
      'Agent added this'
    )
  })

  it('always excludes MEMORY.md while capturing ordinary work', async () => {
    mkdirSync(join(repo, '.vibechemy'))
    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Live checkpoint\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add memory'])

    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Worker checkpoint\n')
    writeFileSync(join(repo, 'src.ts'), 'export const fixed = true\n')
    execFileSync('git', ['-C', repo, 'add', '.vibechemy/MEMORY.md']) // staged noise stays excluded

    expect(await commitAll(repo, 'capture')).toBe(true)
    expect(changedInHead()).toEqual(['src.ts'])
    expect(execFileSync('git', ['-C', repo, 'show', 'HEAD:.vibechemy/MEMORY.md'], { encoding: 'utf8' })).toBe(
      '# Live checkpoint\n'
    )
    expect(await isWorktreeDirty(repo)).toBe(false)
  })

  it('captures ordinary source dirt and a tracked deletion', async () => {
    rmSync(join(repo, 'a.txt'))
    writeFileSync(join(repo, 'src.ts'), 'export const fixed = true\n')

    expect(await commitAll(repo, 'capture')).toBe(true)
    expect(changedInHead()).toEqual(['a.txt', 'src.ts'])
    expect(execFileSync('git', ['-C', repo, 'ls-files', 'a.txt'], { encoding: 'utf8' })).toBe('')
  })

  it('captures both sides of a staged rename from porcelain arrow form', async () => {
    writeFileSync(join(repo, 'old name.ts'), 'export const renamed = true\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add old name'])
    renameSync(join(repo, 'old name.ts'), join(repo, 'new name.ts'))
    execFileSync('git', ['-C', repo, 'add', '-A'])
    expect(execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' })).toContain(' -> ')

    expect(await commitAll(repo, 'capture')).toBe(true)
    expect(execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }).split('\n')).toContain('new name.ts')
    expect(execFileSync('git', ['-C', repo, 'ls-files'], { encoding: 'utf8' }).split('\n')).not.toContain('old name.ts')
  })

  it('skips the commit cleanly when only excluded noise remains', async () => {
    mkdirSync(join(repo, '.vibechemy'))
    writeFileSync(join(repo, 'AGENTS.md'), '# Operator notes\n')
    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Live checkpoint\n')
    execFileSync('git', ['-C', repo, 'add', '-A'])
    execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'add context'])

    writeFileSync(join(repo, 'AGENTS.md'), mergeManagedBlock('# Operator notes\n', 'projected brief'))
    writeFileSync(join(repo, '.vibechemy', 'MEMORY.md'), '# Worker checkpoint\n')
    const before = await currentRef(repo)

    expect(await commitAll(repo, 'capture')).toBe(false)
    expect(await currentRef(repo)).toBe(before)
    expect(await isWorktreeDirty(repo)).toBe(false)
  })
})

describe('removeWorktree — project-root data-loss guards', () => {
  // If an isolated worker loses its worktree, its recorded cwd can point back to the project root.
  // Discard must protect that root even if git refuses to remove it as a worktree.
  let guardRepo: string
  let plainDir: string
  beforeEach(() => {
    guardRepo = mkdtempSync(join(tmpdir(), 'mc-guard-repo-'))
    execFileSync('git', ['-C', guardRepo, 'init', '-q'])
    execFileSync('git', ['-C', guardRepo, 'config', 'user.email', 't@t'])
    execFileSync('git', ['-C', guardRepo, 'config', 'user.name', 't'])
    writeFileSync(join(guardRepo, 'precious.txt'), 'irreplaceable')
    execFileSync('git', ['-C', guardRepo, 'add', '-A'])
    execFileSync('git', ['-C', guardRepo, 'commit', '-q', '-m', 'init'])
    plainDir = mkdtempSync(join(tmpdir(), 'mc-guard-plain-'))
    writeFileSync(join(plainDir, 'precious.txt'), 'irreplaceable')
  })
  afterEach(() => {
    for (const d of [guardRepo, plainDir]) {
      try {
        rmSync(d, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it('REFUSES to remove the repo root itself — throws, root and contents survive', async () => {
    await expect(removeWorktree(guardRepo, guardRepo)).rejects.toThrow(/refus/i)
    expect(existsSync(join(guardRepo, 'precious.txt'))).toBe(true)
  })

  it('refuses even when the path is the repo root via a different spelling', async () => {
    await expect(removeWorktree(guardRepo, `${guardRepo}${'/'}`)).rejects.toThrow(/refus/i)
    expect(existsSync(join(guardRepo, 'precious.txt'))).toBe(true)
  })

  it('never raw-deletes a non-worktree dir OUTSIDE the managed worktrees dir', async () => {
    // git worktree remove fails (plainDir is not a worktree of guardRepo); the old fallback then
    // rm -rf'd it. The fallback must now refuse to touch anything outside the managed dir.
    await expect(removeWorktree(guardRepo, plainDir)).rejects.toThrow(/managed/i)
    expect(existsSync(join(plainDir, 'precious.txt'))).toBe(true)
  })

  it('still self-heals an orphan INSIDE the managed dir', async () => {
    const managed = mkdtempSync(join(tmpdir(), 'mc-guard-managed-'))
    const orphan = join(managed, 'wt-1')
    const base = await currentRef(guardRepo)
    await addWorktree(guardRepo, orphan, 'vc/guard-orphan', base)
    const admin = readdirSync(join(guardRepo, '.git', 'worktrees'))
    rmSync(join(guardRepo, '.git', 'worktrees', admin[0]), { recursive: true, force: true })
    await removeWorktree(guardRepo, orphan, true, managed)
    expect(existsSync(orphan)).toBe(false)
    rmSync(managed, { recursive: true, force: true })
  })
})
