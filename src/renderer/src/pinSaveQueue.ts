export interface PinSaveQueue {
  readonly pending: Promise<string> | undefined
  save(value: string): Promise<string>
}

export async function loadPin(
  pending: Promise<string> | undefined,
  readStored: () => Promise<string | null>
): Promise<string | null> {
  return pending ? pending.catch(() => readStored()) : readStored()
}

export function pinToWrite(saved: string | null, draft: string | null, pending: boolean): string | null {
  if (saved === null || draft === null || (saved === draft && !pending)) return null
  return draft
}

/** Serialize broadcasts and retain only the latest edit while a write is in flight. */
export function createPinSaveQueue(write: (value: string) => Promise<void>): PinSaveQueue {
  let pending: Promise<string> | undefined
  let queued: string | undefined

  async function flush(): Promise<string> {
    try {
      for (;;) {
        const value = queued!
        queued = undefined
        try {
          await write(value)
        } catch (error) {
          if (queued === undefined) throw error
          continue
        }
        if (queued === undefined || queued === value) return value
      }
    } finally {
      pending = undefined
    }
  }

  return {
    get pending() {
      return pending
    },
    save(value) {
      queued = value
      pending ??= Promise.resolve().then(flush)
      return pending
    }
  }
}
