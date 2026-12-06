import { lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Test cleanup for a scratch folder that may hold links (junctions on Windows, symbolic links elsewhere): every link
 * is unlinked first, never entered, and only then is the rest removed recursively. On Windows a recursive remove that
 * meets a junction can follow it (Node 22's rm answers a failed unlink with a stat that follows the link). An entry
 * that cannot be inspected (anything but ENOENT) stops the teardown before the recursive remove.
 */
export function removeTestTree(path: string): void {
  const unlinkLinks = (entry: string): void => {
    let s
    try {
      s = lstatSync(entry)
    } catch (err) {
      // Only a name that is already gone is skipped. Any other failed look stops the teardown: what sits at that
      // name is unknown, so the recursive remove below must not run over it.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }
    if (s.isSymbolicLink()) unlinkSync(entry)
    else if (s.isDirectory()) for (const name of readdirSync(entry)) unlinkLinks(join(entry, name))
  }
  unlinkLinks(path)
  rmSync(path, { recursive: true, force: true })
}
