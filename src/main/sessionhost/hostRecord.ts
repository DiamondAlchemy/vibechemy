import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { SessionHostRefusal } from './hostRefusal'
import type { HostState } from './launcher'

export const HOST_STATE_FILE = 'session-host.json'
export const MAX_STATE_BYTES = 8 * 1024

// Both peers derive this from the directory on their own machine, regardless of how it was spelled at launch.
export function hostFolderIdentity(directory: string): { path: string; id: string } {
  const path = realpathSync.native(directory)
  return { path, id: createHash('sha256').update(path).digest('hex') }
}

export function hostFolderId(directory: string): string {
  return hostFolderIdentity(directory).id
}

// Check the opened file as well as its directory entry. Bound the actual read even if
// a file grows between stat and read; a concurrent replacement is inconclusive.
export function readPrivateRecord(path: string, limit: number, requireSingleLink = true): string | null {
  return readPrivateBytes(path, limit, requireSingleLink)?.toString('utf8') ?? null
}

export function readPrivateBytes(path: string, limit: number, requireSingleLink = true): Buffer | null {
  const entry = lstatSync(path)
  if (!entry.isFile() || (requireSingleLink && entry.nlink !== 1) || entry.size > limit) return null
  const flags =
    process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  let fd: number
  try {
    fd = openSync(path, flags)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Session host file disappeared while opening', { cause: error })
    throw error
  }
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || (requireSingleLink && file.nlink !== 1)) return null
    if (file.ino !== entry.ino || file.dev !== entry.dev) throw new Error('Session host file changed while opening')
    if (file.size > limit) return null
    const buffer = Buffer.alloc(file.size + 1)
    let count = 0
    while (count < buffer.length) {
      const bytes = readSync(fd, buffer, count, buffer.length - count, count)
      if (!bytes) break
      count += bytes
    }
    if (count !== file.size) throw new Error('Session host file changed while reading')
    return buffer.subarray(0, count)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Session host file disappeared during read', { cause: error })
    throw error
  } finally {
    closeSync(fd)
  }
}

export function readBoundedBytesIfPresent(path: string, limit: number, requireSingleLink: boolean): Buffer | null {
  try {
    const bytes = readPrivateBytes(path, limit, requireSingleLink)
    if (bytes === null) throw new Error(`Expected a bounded regular file at ${path}`)
    return bytes
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function openDirectory(path: string): number {
  // libuv supplies backup semantics. Windows FlushFileBuffers also requires write access.
  return openSync(path, process.platform === 'win32' ? 'r+' : 'r')
}

export function flushHostDirectory(path: string): void {
  const dir = openDirectory(path)
  try {
    fsyncSync(dir)
  } finally {
    closeSync(dir)
  }
}

export async function writeHostCredential(
  path: string,
  token: string,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  const key = await withReadBackoff(() => openSync(path, 'wx', 0o600), sleep)
  try {
    try {
      writeFileSync(key, token)
      await withReadBackoff(() => fsyncSync(key), sleep)
    } finally {
      closeSync(key)
    }
    await withReadBackoff(() => flushHostDirectory(dirname(path)), sleep)
  } catch (error) {
    // Exclusive creation succeeded and no child has been started with this key. Removal must not replace the cause.
    try {
      await withReadBackoff(() => rmSync(path, { force: true }), sleep)
    } catch {
      // The key stays behind; its generation never started.
    }
    throw error
  }
}

export function hostWriteFailure(
  path: string,
  cause: unknown,
  recordPath = basename(path) === HOST_STATE_FILE ? path : join(dirname(dirname(path)), HOST_STATE_FILE)
): SessionHostRefusal {
  const code = (cause as NodeJS.ErrnoException)?.code
  const repair =
    code === 'ENOSPC' || code === 'EDQUOT'
      ? 'Free disk space and retry.'
      : code === 'EROFS'
        ? 'The volume is read-only. Make it writable and retry.'
        : code === 'EACCES' || code === 'EPERM'
          ? 'Check write permissions and retry.'
          : 'Check write access and retry.'
  return new SessionHostRefusal(
    'archive-unavailable',
    `Could not write ${path}. ${repair} ${code ? code + ' ' : ''}${cause instanceof Error ? cause.message : cause}`,
    recordPath,
    undefined,
    { cause }
  )
}

// Keep the same file handle through rename. On Windows libuv opens with backup semantics and
// shares delete access. FlushFileBuffers needs write access even on the directory handle.
export function stageDurableFile(
  path: string,
  contents: string
): { readonly renamed: boolean; publish(): void; close(): void } {
  const dir = dirname(path),
    temp = join(dir, `.${basename(path)}.${randomUUID()}.tmp`)
  let directory: number | undefined,
    file: number | undefined,
    renamed = false
  function close(): void {
    try {
      try {
        if (file !== undefined) closeSync(file)
      } finally {
        try {
          if (file !== undefined && !renamed) rmSync(temp, { force: true })
        } finally {
          if (directory !== undefined) closeSync(directory)
        }
      }
    } catch (error) {
      throw hostWriteFailure(path, error)
    }
  }
  try {
    directory = openDirectory(dir)
    file = openSync(temp, 'wx', 0o600)
    writeFileSync(file, contents)
    fsyncSync(file)
    fsyncSync(directory)
  } catch (error) {
    close()
    throw hostWriteFailure(path, error)
  }
  const fd = file,
    parent = directory
  return {
    close,
    get renamed() {
      return renamed
    },
    publish() {
      try {
        renameSync(temp, path)
        renamed = true
        fsyncSync(fd)
        fsyncSync(parent)
      } catch (error) {
        throw hostWriteFailure(path, error)
      }
    }
  }
}

// The rename commits the choice. A late flush or close needs fresh handles.
export async function publishDecision(
  path: string,
  contents: string,
  verify: (() => Promise<void>) | undefined,
  sleep: (ms: number) => Promise<void>,
  pending: (cause: unknown) => SessionHostRefusal
): Promise<void> {
  const staged = stageDurableFile(path, contents)
  try {
    try {
      await verify?.()
      staged.publish()
    } finally {
      staged.close()
    }
  } catch (error) {
    if (!staged.renamed) throw error
    // close() may report an error after releasing the descriptor. Verify the
    // published decision and flush it on fresh handles without another rename.
    try {
      await flushPublishedFile(path, contents, sleep)
    } catch (cause) {
      throw pending(cause)
    }
  }
}

export function flushPublishedFile(
  path: string,
  contents: string,
  sleep: (ms: number) => Promise<void>
): Promise<void> {
  return withReadBackoff(() => {
    if (readPrivateRecord(path, Buffer.byteLength(contents), process.platform !== 'win32') !== contents)
      throw new Error(`The committed decision at ${path} changed`)
    const fd = openSync(path, constants.O_RDWR | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW))
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    flushHostDirectory(dirname(path))
  }, sleep)
}

export function writeDurableFile(
  path: string,
  contents: string,
  beforeRename?: () => void,
  onRenamed?: () => void
): void {
  const staged = stageDurableFile(path, contents)
  try {
    beforeRename?.()
    staged.publish()
  } finally {
    if (staged.renamed) onRenamed?.()
    staged.close()
  }
}

export function writeHostState(
  path: string,
  state: HostState,
  beforeRename?: () => void,
  onRenamed?: () => void
): void {
  writeDurableFile(path, JSON.stringify(state, null, 2), beforeRename, onRenamed)
}

/** Brief sharing violations are common on Windows. Retry I/O, never a parse result. */
export async function withReadBackoff<T>(
  read: () => T,
  sleep: (ms: number) => Promise<void>,
  retry?: (error: unknown) => boolean
): Promise<T> {
  for (let delay = 100; ; delay *= 2) {
    try {
      return read()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || delay > 200 || (retry && !retry(error))) throw error
      await sleep(delay)
    }
  }
}
