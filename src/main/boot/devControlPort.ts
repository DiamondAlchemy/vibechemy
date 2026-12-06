/**
 * The control-plane port check that runs behind the dev instance lock. The lock keeps current
 * dev builds apart, but an older dev build does not know it: the lock admits a new instance
 * beside that build, which would rewrite the shared client configs and then fail to bind. So a
 * dev instance that holds the lock still checks, before the first shared writer, that it can have
 * the control-plane port. Packaged production never reaches this module.
 */
import { createServer } from 'node:net'

export interface DevPortRefusal {
  title: string
  message: string
}

/** Re-checks before calling the port taken, so a dev restart outlasts its quitting predecessor (5 s in all). */
export const DEV_PORT_RECHECK_MS = [500, 1000, 1500, 2000]

function bindOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'EADDRINUSE'))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)))
  })
}

/** True when the loopback port the control plane binds stays in use through the re-check schedule. */
export async function isLoopbackPortTaken(port: number, recheckMs: number[] = DEV_PORT_RECHECK_MS): Promise<boolean> {
  for (const delay of recheckMs) {
    if (!(await bindOnce(port))) return false
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
  return bindOnce(port)
}

export function devPortRefusal(port: number, platform: NodeJS.Platform): DevPortRefusal {
  const find = platform === 'win32' ? `netstat -ano | findstr :${port}` : `lsof -iTCP:${port} -sTCP:LISTEN`
  return {
    title: 'Vibechemy dev is already running',
    message:
      `Port ${port}, the development control plane, is already in use, possibly by an older development build.\n\n` +
      'Quit the other instance, then relaunch.\n\n' +
      `If none is open, find what holds the port with:\n  ${find}\n\n` +
      'Nothing was written.'
  }
}
