import { describe, expect, it, vi } from 'vitest'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTestTree } from './testRemoveTree'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), rmSync: vi.fn(actual.rmSync) }
})
const actual = await vi.importActual<typeof import('node:fs')>('node:fs')

describe('test cleanup that may meet a junction', () => {
  it('stops before the recursive remove when an entry cannot be inspected', () => {
    const root = mkdtempSync(join(tmpdir(), 'mc-remove-tree-'))
    mkdirSync(join(root, 'inner'))
    writeFileSync(join(root, 'inner', 'unknown'), 'bytes')
    vi.mocked(lstatSync).mockImplementation(((path: string, options?: object) => {
      if (String(path).endsWith('unknown')) throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' })
      return actual.lstatSync(path, options as never)
    }) as typeof lstatSync)
    try {
      expect(() => removeTestTree(root)).toThrow(/EPERM/)
      expect(rmSync).not.toHaveBeenCalled()
      expect(existsSync(join(root, 'inner', 'unknown'))).toBe(true)
    } finally {
      vi.mocked(lstatSync).mockImplementation(actual.lstatSync)
      removeTestTree(root)
    }
    expect(existsSync(root)).toBe(false)
  })

  it('skips an entry that is already gone', () => {
    const root = mkdtempSync(join(tmpdir(), 'mc-remove-tree-'))
    expect(() => removeTestTree(join(root, 'never-made'))).not.toThrow()
    removeTestTree(root)
    expect(existsSync(root)).toBe(false)
  })
})
