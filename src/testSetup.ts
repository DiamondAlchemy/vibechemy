// First import on purpose: it records the temp folder and the three names before any other module loads.
import { tempAtLoad } from './testTempAtLoad'
import { inject } from 'vitest'
import { randomUUID } from 'node:crypto'
import { setTmuxSocket } from './main/sessions/tmux'

process.env.TMUX_TMPDIR = inject('tmuxTestRoot')

// The run's temp root reaches this fork in its spawn environment (src/testGlobalSetup.ts), before the first
// line of module code. Never let a test file write to the real temp folder if that ever stops being true.
const testTempRoot = inject('testTempRoot')
const wrong = Object.entries(tempAtLoad).filter(([, value]) => value !== testTempRoot)
if (wrong.length > 0) {
  const seen = wrong.map(([name, value]) => `${name}=${value}`).join(', ')
  throw new Error(`This test fork did not start with the run's temp root ${testTempRoot}: ${seen}`)
}

// Every test file starts isolated, including new integrations that omit their own override.
// Never initialize a test session on the module's production default socket.
setTmuxSocket(`vibechemy-test-${process.pid}-${randomUUID()}`)
