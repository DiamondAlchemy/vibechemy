import { mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { removeTestTree } from './testRemoveTree'

/** A link to a folder as an ordinary process could plant it: on Windows a junction, which needs no elevation. */
export function folderLink(target: string, path: string): void {
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : undefined)
}

/**
 * Whether this host lets a test make a FILE symbolic link. Windows refuses one at an app's own rights (EPERM) unless
 * the shell is elevated or Developer Mode is on, and a junction cannot link to a file. Probed in a scratch folder.
 */
export function hostMakesFileSymlinks(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'mc-symlink-probe-'))
  try {
    writeFileSync(join(dir, 'target'), '')
    symlinkSync(join(dir, 'target'), join(dir, 'link'), 'file')
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return false
    throw err
  } finally {
    removeTestTree(dir)
  }
}
