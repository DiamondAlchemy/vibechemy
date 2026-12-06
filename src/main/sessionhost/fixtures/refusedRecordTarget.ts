import { expect } from 'vitest'
import { findOrStartHost, SessionHostRefusal } from '../launcher'

// Exercise the public launcher unchanged; check the actual refusal before its
// caller inspects the code or takes a recovery choice.
export const launchCheckingRefusals: typeof findOrStartHost = (options) =>
  findOrStartHost(options).catch((error: unknown) => {
    if (error instanceof SessionHostRefusal) {
      for (const promise of [
        'continue with the current host',
        'selects the previous host again',
        'will complete at the next start'
      ])
        expect(error.message.toLowerCase()).not.toContain(promise)
    }
    throw error
  })

/** Obtain the same bound recovery choice as the dialog after a temporary handshake failure. */
export async function refusedRecordTarget(userDataDir: string): Promise<string> {
  try {
    await findOrStartHost({
      userDataDir,
      reuseTimeoutMs: 0,
      connect: async () => {
        throw new Error('fixture handshake unavailable')
      },
      spawn: () => {
        throw new Error('expected a recorded host')
      }
    })
  } catch (error) {
    if (error instanceof SessionHostRefusal && error.recoveryTarget) return error.recoveryTarget
    throw error
  }
  throw new Error('expected a bound refusal')
}
