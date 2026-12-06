import { expect, it } from 'vitest'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadOrCreateToken } from './server'

// Checks POSIX file permission bits.
it.skipIf(process.platform === 'win32').each(['empty-public', 'dangling-link', 'existing-link', 'existing-token'] as const)(
  'publishes the master token privately for %s',
  (kind) => {
    const root = mkdtempSync(join(tmpdir(), 'mc-bearer-'))
    const file = join(root, 'token')
    const outside = join(root, 'outside')
    try {
      if (kind === 'empty-public') {
        writeFileSync(file, '')
        chmodSync(file, 0o644)
      }
      if (kind === 'existing-token') {
        writeFileSync(file, 'stable-fixture-token')
        chmodSync(file, 0o644)
      }
      if (kind === 'existing-link') {
        writeFileSync(outside, 'OUTSIDE')
        chmodSync(outside, 0o644)
      }
      if (kind.endsWith('link')) symlinkSync(outside, file)
      const token = loadOrCreateToken(file)
      expect(lstatSync(file).isSymbolicLink()).toBe(false)
      expect(lstatSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(file, 'utf8')).toBe(token)
      expect(loadOrCreateToken(file)).toBe(token)
      if (kind === 'existing-token') expect(token).toBe('stable-fixture-token')
      if (kind === 'dangling-link') expect(existsSync(outside)).toBe(false)
      if (kind === 'existing-link') {
        expect(readFileSync(outside, 'utf8')).toBe('OUTSIDE')
        expect(lstatSync(outside).mode & 0o777).toBe(0o644)
        expect(token).not.toBe('OUTSIDE')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
)
