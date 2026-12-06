import { appendFileSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hostFolderId, withReadBackoff } from './hostRecord'
import { parseArgs } from './args'
import { startServer } from './server'

async function main(): Promise<void> {
  // Electron needed this switch to enter Node mode. It belongs to this launch alone.
  delete process.env.ELECTRON_RUN_AS_NODE
  const ignoreHangup = (): void => {}
  process.on('SIGHUP', ignoreHangup)
  const { socket, tokenFile, exitWhenEmpty, scrollback, log, publicationMs } = parseArgs(process.argv.slice(2))
  const token = (await withReadBackoff(() => readFileSync(tokenFile, 'utf8'), delay)).trim()
  const server = await startServer({
    socket,
    token,
    folderId: hostFolderId(dirname(tokenFile)),
    exitWhenEmpty,
    scrollback,
    publicationMs
  })
  const stop = (): void => {
    void server.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  // The log is best-effort: a listening host keeps serving when it cannot be written.
  const note = (event: string): void => {
    try {
      if (log) appendFileSync(log, new Date().toISOString() + ` ${event}\n`)
    } catch {
      // Best-effort.
    }
  }
  try {
    note('listening')
    await server.closed
    note('stopped')
  } finally {
    process.off('SIGHUP', ignoreHangup)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    await server.close()
  }
}
void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
