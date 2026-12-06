import { expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'
import setup from './testGlobalSetup'
import { TEMP_ENV_NAMES } from './testTmuxSandbox'

/** A stand-in project: records what setup provides to it. */
function project(): { provided: Record<string, string>; project: TestProject } {
  const provided: Record<string, string> = {}
  const provide = (key: string, value: string): void => {
    provided[key] = value
  }
  return { provided, project: { provide } as unknown as TestProject }
}

// Runs the real global setup inside this fork: it points this fork's temp names at a new sandbox until the
// last teardown, then puts them back.
it('shares one sandbox across projects and tears it down with the last one', async () => {
  const before = TEMP_ENV_NAMES.map((name) => process.env[name])
  const info = vi.spyOn(console, 'info').mockImplementation(() => {})
  const a = project()
  const b = project()
  const teardownA = setup(a.project)
  const teardownB = setup(b.project)
  let teardownC: (() => Promise<void>) | undefined
  try {
    expect(b.provided).toEqual(a.provided)
    const { tmuxTestRoot: root, testTempRoot: temp } = a.provided
    expect(temp).toBe(join(root, 'tmp'))
    expect(tmpdir()).toBe(temp)
    expect(info).toHaveBeenCalledTimes(2) // TMUX_TEST_ROOT and TEST_TEMP_ROOT, once for the run

    await teardownA()
    await teardownA() // a repeated teardown does not count twice
    expect(existsSync(root)).toBe(true)
    expect(tmpdir()).toBe(temp)

    await teardownB()
    expect(existsSync(root)).toBe(false)
    expect(TEMP_ENV_NAMES.map((name) => process.env[name])).toEqual(before)

    // After the last teardown (a watch-mode restart), the next setup makes a new sandbox.
    const c = project()
    teardownC = setup(c.project)
    expect(c.provided.tmuxTestRoot).not.toBe(root)
    await teardownC()
    expect(existsSync(c.provided.tmuxTestRoot)).toBe(false)
  } finally {
    await teardownA()
    await teardownB()
    await teardownC?.()
    info.mockRestore()
    TEMP_ENV_NAMES.forEach((name, index) => {
      const value = before[index]
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    })
  }
})
