import { rm } from 'node:fs/promises'
import { expect, vi } from 'vitest'
import * as terminal from '../terminal'

// Observe real spawns, including respawns and programs whose client disconnects.
// Read the PID at teardown because ConPTY can publish it after spawn returns.
export function trackPanePids(): () => number[] {
  const spawned = vi.spyOn(terminal, 'spawnProgram')
  return () => {
    const pids = spawned.mock.results.flatMap((result) =>
      result.type === 'return' && result.value.pid > 0 ? [result.value.pid] : []
    )
    spawned.mockRestore()
    return pids
  }
}

export function killTestHost(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

export async function waitForTestProcessExit(pid: number): Promise<void> {
  await expect
    .poll(
      () => {
        try {
          process.kill(pid, 0)
          return 'running'
        } catch (error) {
          return (error as NodeJS.ErrnoException).code
        }
      },
      { timeout: 5000, interval: 25, message: `waiting for test PID ${pid} to exit` }
    )
    .toBe('ESRCH')
}

export async function removeHostTestDirectory(dir: string, pids: Iterable<number> = []): Promise<void> {
  await Promise.all([...new Set(pids)].map(waitForTestProcessExit))
  // Windows can still hold a nested cwd briefly after its process disappears.
  await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
