import type { EventEmitter } from 'node:events'
export const QUEUE_BYTES = 8 * 1024 * 1024
export const HANDSHAKE_BYTES = 4096
export const HANDSHAKE_MS = 5000

export function boundedWriter(
  socket: { write(line: string, done: () => void): unknown },
  limit = QUEUE_BYTES
): (line: string) => boolean {
  let queued = 0
  return (line) => {
    const bytes = Buffer.byteLength(line)
    if (queued + bytes > limit) return false
    queued += bytes
    socket.write(line, () => {
      queued -= bytes
    })
    return true
  }
}

export class PendingHandshakes {
  private count = 0
  admit(peer: Pick<EventEmitter, 'once' | 'off'> & { destroy(): unknown }): (() => void) | undefined {
    if (this.count >= 64) return undefined
    this.count++
    let pending = true
    const timer = setTimeout(() => {
      release()
      peer.destroy()
    }, HANDSHAKE_MS)
    const release = (): void => {
      if (!pending) return
      pending = false
      clearTimeout(timer)
      peer.off('close', release)
      this.count--
    }
    peer.once('close', release)
    return release
  }
}
