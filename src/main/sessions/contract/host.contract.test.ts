import { removeHostTestDirectory } from '../../sessionhost/fixtures/teardown'
import { describe, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineSessionBackendContract } from './defineContract'
import { createHostBackend } from './hostBackend'
import type { ContractGap } from './types'

// The host requires neither tmux nor a POSIX shell. These backend differences apply on every
// supported platform.
const knownGaps: ContractGap[] = [
  'b.deadLine', // translated by the tmux adapter
  'd.scrollRegion', // host scroll-region capture differs
  'f.refusedMessage', // translated by the tmux adapter
  'f.refusedZero' // translated by the tmux adapter
]

defineSessionBackendContract('session host', createHostBackend, { backend: 'host', knownGaps })

describe('session host: terminal queries', () => {
  const PROBE = fileURLToPath(new URL('./fixtures/probe.mjs', import.meta.url))
  // The host answers on POSIX; on Windows the console host answers and the host must not.
  // The contract's probe waits for its cursor position query to be answered before it is ready.
  it('answers a cursor position query with no viewer attached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-query-'))
    const backend = await createHostBackend()
    try {
      const ready = join(dir, 'ready')
      await backend.create(
        'query',
        { file: process.execPath, args: [PROBE, JSON.stringify({ ready })], cwd: dir, env: {} },
        { cols: 40, rows: 6 }
      )
      const deadline = Date.now() + 3000
      while (!existsSync(ready)) {
        if (Date.now() > deadline) throw new Error('No answer to the cursor position query within 3000 ms')
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    } finally {
      await backend.dispose()
      await removeHostTestDirectory(dir)
    }
  })
})
