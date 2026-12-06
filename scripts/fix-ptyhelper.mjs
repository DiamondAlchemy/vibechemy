/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import { chmodSync, lstatSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

function fixHelpers(path) {
  try {
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const entry of readdirSync(path)) fixHelpers(join(path, entry))
    } else if (stat.isFile() && basename(path) === 'spawn-helper') {
      chmodSync(path, stat.mode | (0o111 & ~process.umask()))
    }
  } catch {
    // Match the original best-effort find/chmod, including absent or inaccessible files.
  }
}

if (process.platform !== 'win32') fixHelpers('node_modules/node-pty')
