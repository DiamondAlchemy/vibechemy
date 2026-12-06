import { expect, inject, it } from 'vitest'
import { tmuxSocket } from './tmux'

it('isolates integration tests from both application tmux sockets before any command runs', () => {
  expect(tmuxSocket()).toMatch(/^vibechemy-test-/)
})

it('gives every worker the owned per-run tmux socket directory', () => {
  const root = inject('tmuxTestRoot')
  expect(root).toMatch(/mct-/)
  expect(process.env.TMUX_TMPDIR).toBe(root)
})
