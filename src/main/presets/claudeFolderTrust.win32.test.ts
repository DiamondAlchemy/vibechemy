import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { trustClaudeFolder } from './claudeProfileConfig'

// Windows FlushFileBuffers needs a handle with write access: fsync through a read-only handle
// fails with EPERM there, while macOS and Linux accept it. Reproduce that rule on any host.
const readOnly = new Set<number>()
const paths = new Map<number, string>()
const synced: string[] = []
let windowsRule = true
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args)
      if (args[1] === 'r') readOnly.add(fd)
      paths.set(fd, String(args[0]))
      return fd
    },
    closeSync: (fd: number) => {
      readOnly.delete(fd)
      paths.delete(fd)
      fs.closeSync(fd)
    },
    fsyncSync: (fd: number) => {
      if (windowsRule && readOnly.has(fd))
        throw Object.assign(new Error('EPERM: operation not permitted, fsync'), { code: 'EPERM' })
      synced.push(paths.get(fd) ?? '')
      fs.fsyncSync(fd)
    }
  }
})

const roots: string[] = []
afterEach(() => {
  roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true }))
  synced.length = 0
  windowsRule = true
})

// POSIX only: on a Windows host the simulated darwin path opens files and the folder read-only, and
// real Windows refuses those flushes (EPERM) whatever this mock allows.
it.skipIf(process.platform === 'win32')(
  'flushes the parent directory after the rename on macOS and Linux',
  async () => {
    windowsRule = false
    const root = mkdtempSync(join(tmpdir(), 'mc-folder-trust-posix-'))
    roots.push(root)
    const file = join(root, '.claude.json')
    writeFileSync(file, '{}')
    expect(await trustClaudeFolder(file, '/work/repo', { platform: 'darwin' })).toBe(true)
    expect(synced).toContain(root)
  }
)

it('records Windows folder trust through a handle Windows can flush', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mc-folder-trust-win32-'))
  roots.push(root)
  const file = join(root, '.claude.json')
  writeFileSync(file, '{}')
  expect(await trustClaudeFolder(file, 'C:\\work\\project', { platform: 'win32' })).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe('{"projects":{"C:/work/project":{"hasTrustDialogAccepted":true}}}')
  expect(readdirSync(root)).toEqual(['.claude.json'])
  expect(synced).not.toContain(root)
})
