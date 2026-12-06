import { describe, expect, it, vi } from 'vitest'
import { verifyStartup } from './startup'

describe('startup observation window', () => {
  it('checks the full window, including a death just before its end', async () => {
    let time = 0
    await expect(
      verifyStartup('worker', {
        live: async () => time < 2400,
        capture: async () => 'failure tail',
        now: () => time,
        delay: async (ms) => {
          time += ms
        }
      })
    ).rejects.toThrow('Process exited during startup: failure tail')
    expect(time).toBe(2400)
  })

  it('accepts a process still live at the deadline and does not require terminal output', async () => {
    let time = 0
    const live = vi.fn(async () => true)
    await verifyStartup('worker', {
      live,
      capture: async () => '',
      now: () => time,
      delay: async (ms) => {
        time += ms
      }
    })
    expect(time).toBe(2500)
    expect(live).toHaveBeenCalledTimes(26)
  })
})
