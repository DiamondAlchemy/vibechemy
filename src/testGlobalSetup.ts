import type { TestProject } from 'vitest/node'
import { createTmuxTestSandbox, pointTempDirsAt, type TmuxTestSandbox } from './testTmuxSandbox'

declare module 'vitest' {
  export interface ProvidedContext {
    tmuxTestRoot: string
    testTempRoot: string
  }
}

interface SharedRun {
  sandbox: TmuxTestSandbox
  restoreTemp: () => void
  users: number
}

// One sandbox per vitest process, shared by every project's setup call: the forks of all projects copy this
// one process's environment. Kept on globalThis because each project may load this file in its own module runner.
const store = globalThis as typeof globalThis & { __vibechemyTestRun?: SharedRun }

export default function setup(project: TestProject): () => Promise<void> {
  if (!store.__vibechemyTestRun) {
    const sandbox = createTmuxTestSandbox()
    // Before any fork exists: vitest copies this process's environment into each fork it spawns, so the forks,
    // every module they load and every child they start see the run's temp root from their first line.
    store.__vibechemyTestRun = { sandbox, restoreTemp: pointTempDirsAt(sandbox.tempRoot), users: 0 }
    // Also gives an interrupted-run owner an exact path; SIGKILL cannot execute teardown.
    console.info(`TMUX_TEST_ROOT ${sandbox.root}`)
    console.info(`TEST_TEMP_ROOT ${sandbox.tempRoot}`)
  }
  const run = store.__vibechemyTestRun
  run.users++
  project.provide('tmuxTestRoot', run.sandbox.root)
  project.provide('testTempRoot', run.sandbox.tempRoot)
  let released = false
  return async () => {
    if (released) return
    released = true
    if (--run.users > 0) return
    if (store.__vibechemyTestRun === run) delete store.__vibechemyTestRun
    // The last project out: this process stops pointing at the folder first; dispose stops the owned tmux
    // servers (their panes may sit in the temp root) and only then removes the run folder.
    run.restoreTemp()
    await run.sandbox.dispose()
  }
}
