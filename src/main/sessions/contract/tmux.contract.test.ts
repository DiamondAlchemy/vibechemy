import { describe, it } from 'vitest'
import { execFileSync } from 'node:child_process'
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
  defineSessionBackendContract('tmux', createTmuxBackend, {
    knownGaps: ['c.reason'],
    backend: 'tmux',
    retainsDeadPid: (name) => {
      // Ask tmux independently of the adapter. 3.6b keeps its dead pane's PID and 3.8 leaves the field empty.
      const format = '#{pane_dead} #{?pane_pid,retained,absent}'
      const args = ['-L', tmuxSocket(), 'display-message', '-p', '-t', name, format]
      const state = execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000 }).trimEnd()
      if (state === '1 retained') return true
      if (state === '1 absent') return false
      throw new Error(`Unexpected dead pane state for ${name}: ${JSON.stringify(state)}`)
    },
    pastedEscape: () => {
      // Ask the running test server. paste-buffer gained -S when the default began escaping control bytes.
      const args = ['-L', tmuxSocket(), 'list-commands', '-F', '#{command_list_usage}', 'paste-buffer']
      const usage = execFileSync('tmux', args, { encoding: 'utf8', timeout: 5000 })
      const flags = /^\[-([A-Za-z]+)\](?=\s|$)/.exec(usage.trim())
      if (!flags) throw new Error(`Unexpected tmux paste-buffer usage: ${JSON.stringify(usage)}`)
      return flags[1].includes('S') ? '^[' : '\x1b'
    }
  })
}
