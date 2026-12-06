import { expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeWorktree } from './worktree'

it.each(['direct', 'alias'] as const)(
  'preserves the actual repository when its %s ancestor is passed for deletion',
  async (spelling) => {
    const root = mkdtempSync(join(tmpdir(), 'mc-ancestor-'))
    const managed = join(root, 'managed')
    const group = join(managed, 'group')
    const repo = join(group, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init', '-q', repo])
    writeFileSync(join(repo, 'KEEP'), 'IRREPLACEABLE')
    symlinkSync(managed, join(root, 'alias'))
    const target = spelling === 'direct' ? group : join(root, 'alias', 'group')
    try {
      const result = await removeWorktree(
        repo,
        target,
        true,
        spelling === 'direct' ? managed : join(root, 'alias')
      ).catch((e: Error) => e)
      expect(existsSync(join(repo, '.git'))).toBe(true)
      expect(readFileSync(join(repo, 'KEEP'), 'utf8')).toBe('IRREPLACEABLE')
      expect(result).toBeInstanceOf(Error)
      expect(String(result)).toMatch(/repository root/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
