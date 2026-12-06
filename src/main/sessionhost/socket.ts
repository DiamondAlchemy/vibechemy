import { lstat, mkdir, unlink } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'
import { dirname, join } from 'node:path'

export function checkSocketPath(path: string): void {
  if (!path || path.includes('\0')) throw new Error('Invalid local socket path')
  if (process.platform === 'win32') {
    if (!/^\\\\\.\\pipe\\[^\\/]+$/i.test(path)) throw new Error('Expected a local Windows named pipe')
  } else if (Buffer.byteLength(path) > (process.platform === 'linux' ? 107 : 103)) {
    // Node can successfully bind a *truncated* sockaddr_un pathname on macOS.
    throw new Error('Unix socket path too long')
  }
}
export function listenSocket(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    function failed(error: Error): void {
      server.off('listening', ready)
      reject(error)
    }
    function ready(): void {
      server.off('error', failed)
      resolve()
    }
    server.once('error', failed).once('listening', ready).listen({ path })
  })
}
function confirmAbandoned(path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createConnection({ path })
    probe.once('connect', () => {
      probe.destroy()
      reject(Object.assign(new Error('Socket already in use'), { code: 'EADDRINUSE' }))
    })
    probe.once('error', (error: NodeJS.ErrnoException) => (error.code === 'ECONNREFUSED' ? resolve() : reject(error)))
    probe.setTimeout(1000, () => {
      probe.destroy()
      reject(new Error('Socket probe timed out'))
    })
  })
}

async function bindUnix(server: Server, path: string): Promise<void> {
  checkSocketPath(path)
  try {
    if (!(await lstat(path)).isSocket()) throw new Error('Socket path occupied by a non-socket file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  try {
    return await listenSocket(server, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
  }
  const stale = await lstat(path)
  if (!stale.isSocket()) throw new Error('Socket path occupied by a non-socket file')
  await confirmAbandoned(path)

  // Serialize competing removers on a second Unix socket keyed by the abandoned inode.
  // A crashed remover's own stale socket can be reclaimed by the same procedure.
  const claim = createServer((peer) => peer.destroy())
  await bindUnix(claim, join(dirname(path), '.recover-' + stale.ino.toString(36)))
  try {
    const current = await lstat(path)
    if (current.dev !== stale.dev || current.ino !== stale.ino) throw new Error('Socket changed during startup')
    await confirmAbandoned(path)
    await unlink(path)
    await listenSocket(server, path)
  } finally {
    await new Promise<void>((resolve) => claim.close(() => resolve()))
  }
}
export async function listenLocal(server: Server, path: string): Promise<void> {
  checkSocketPath(path)
  if (process.platform === 'win32') return listenSocket(server, path)
  const dir = dirname(path)
  await mkdir(dir, { mode: 0o700, recursive: true })
  const parent = await lstat(dir)
  if (!parent.isDirectory() || parent.uid !== process.getuid?.() || (parent.mode & 0o777) !== 0o700)
    throw new Error('Socket directory must be private (0700) and owned by the host user')
  await bindUnix(server, path)
}
