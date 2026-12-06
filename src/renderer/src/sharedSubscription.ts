/** Keep one preload listener per event channel, regardless of mounted pane count. */
export function sharedSubscription<T>(
  subscribe: (cb: (value: T) => void) => () => void
): (cb: (value: T) => void) => () => void {
  const listeners = new Map<symbol, (value: T) => void>()
  let disconnect: (() => void) | undefined
  return (cb) => {
    const key = Symbol()
    listeners.set(key, cb)
    if (!disconnect)
      disconnect = subscribe((value) => {
        // A callback can unmount another consumer or mount a new one during delivery.
        for (const [id, listener] of [...listeners]) {
          if (listeners.has(id)) listener(value)
        }
      })
    return () => {
      listeners.delete(key)
      if (!listeners.size && disconnect) {
        disconnect()
        disconnect = undefined
      }
    }
  }
}
