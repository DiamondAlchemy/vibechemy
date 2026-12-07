import { expect, it, vi } from 'vitest'
import type { SessionInfo } from '@shared/sessionhost/protocol'
import { createHostTmuxApi } from './hostTmuxApi'

it('keeps the pane ID when the host reports no program PID', async () => {
  const session: SessionInfo = {
    name: 'worker',
    serial: 4,
    pid: null,
    dead: true,
    exitCode: 1,
    signal: null,
    cols: 80,
    rows: 24,
    viewers: 0,
    createdAt: 1
  }
  const request = vi.fn().mockResolvedValue([session])
  const api = createHostTmuxApi({ request })

  await expect(api.paneIdentity('worker')).resolves.toEqual({ paneId: '%4', pid: null })
  expect(request.mock.calls).toEqual([[{ op: 'census' }]])
})
