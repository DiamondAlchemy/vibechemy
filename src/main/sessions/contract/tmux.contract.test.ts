import { describe, it } from 'vitest'
import { tmuxSocket } from '../tmux'
import { defineSessionBackendContract } from './defineContract'
import { createTmuxBackend } from './tmuxBackend'

if (process.platform === 'win32') {
  describe.skip('session backend contract: tmux', () => {
    it('needs tmux, which Windows does not have', () => {})
  })
} else {
  // testSetup.ts gives every test file its own socket under a private TMUX_TMPDIR.
  if (!/^vibechemy-test-/.test(tmuxSocket())) throw new Error(`Refusing to run on tmux socket ${tmuxSocket()}`)
  // A missing working directory kills the launch before tmux retains anything: the reason is lost.
  defineSessionBackendContract('tmux', createTmuxBackend, { knownGaps: ['c.reason'], tmuxExact: true })
}
