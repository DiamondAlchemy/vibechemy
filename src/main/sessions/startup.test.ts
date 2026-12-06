import { describe, expect, it, vi } from 'vitest'
import { verifyStartup, type StartupProbe } from './startup'

describe('startup observation window', () => {
  it.each(['', 'starting'])('captures the final diagnostic after exit when the first capture was %j', async (first) => {
    let dead = false
    const capture = vi.fn(async () => (dead ? 'startup refusal\r\n' : first))
    const live = async (): Promise<boolean> => {
      dead = true
      return false
    }
    await expect(verifyStartup('worker', { capture, live })).rejects.toMatchObject({
      output: 'startup refusal\n',
      message: 'Process exited during startup: startup refusal'
    })
    expect(capture).toHaveBeenCalledTimes(2)
  })

  it.each(['empty', 'failed'])('keeps the earlier diagnostic when the final capture is %s', async (result) => {
    const capture = vi.fn<StartupProbe['capture']>().mockResolvedValueOnce('early diagnostic')
    if (result === 'empty') capture.mockResolvedValueOnce('   \n')
    else capture.mockRejectedValueOnce(new Error('pane no longer exists'))
    await expect(verifyStartup('worker', { capture, live: async () => false })).rejects.toMatchObject({
      output: 'early diagnostic',
      message: 'Process exited during startup: early diagnostic'
    })
    expect(capture).toHaveBeenCalledTimes(2)
  })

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
