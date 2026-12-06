import { describe, it, expect, vi } from 'vitest'
const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', () => ({
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import { isPaneLive, paneIdentity, setTmuxSocket } from './tmux'
setTmuxSocket('mc-audit-empty-unit')
function responses(...values: (string | Error)[]): void {
  exec.mockReset()
  for (const v of values) {
    if (v instanceof Error) exec.mockRejectedValueOnce(v)
    else exec.mockResolvedValueOnce({ stdout: v, stderr: '' })
  }
}
describe('empty tmux reads require independent absence evidence', () => {
  it.each([isPaneLive, paneIdentity])('never treats a live target as absent after an empty display', async (read) => {
    responses('', '') // successful has-session
    await expect(read('%1')).rejects.toThrow('Invalid tmux pane')
    expect(exec).toHaveBeenCalledTimes(2)
  })
  it.each([isPaneLive, paneIdentity])('propagates a failed confirmation census', async (read) => {
    responses('', new Error('fork failed'))
    await expect(read('%1')).rejects.toThrow('fork failed')
  })
})
