import { openSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/** Publish a complete owner-only file; existing modes/symlinks and stale temp files cannot leak bytes. */
export function writePrivateFile(path: string, body: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`)
  let fd: number | undefined
  let owned = false
  try {
    fd = openSync(temp, 'wx', 0o600)
    owned = true
    writeFileSync(fd, body)
    closeSync(fd)
    fd = undefined
    renameSync(temp, path)
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (owned) {
      try {
        unlinkSync(temp)
      } catch {
        /* already renamed */
      }
    }
  }
}
