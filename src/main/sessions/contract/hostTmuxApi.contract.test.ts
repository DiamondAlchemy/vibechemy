import { removeHostTestDirectory, trackPanePids } from '../../sessionhost/fixtures/teardown'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionClient, type Attachment } from '../../sessionhost/client'
import { startServer } from '../../sessionhost/server'
import { createHostTmuxApi } from '../hostTmuxApi'
import { defineSessionBackendContract } from './defineContract'
import { createTmuxApiBackend } from './tmuxApiBackend'
import type { ContractBackend, ContractGap, Size, Viewer } from './types'

// Runs on every platform, Windows included: uses the cross-platform session host
// through `createHostTmuxApi` and `createTmuxApiBackend` with zero tmux involvement.
// Only the scroll-region capture differs. Keep every other contract case active.
const knownGaps: ContractGap[] = ['d.scrollRegion']

async function makeHostTmuxApiContractBackend(): Promise<ContractBackend> {
  const dir = mkdtempSync(join(tmpdir(), 'vc-host-api-'))
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\vc-host-api-${randomUUID()}` : join(dir, 'p', 's')
  const token = randomUUID()
  const panePids = trackPanePids()
  const server = await startServer({ socket, token })
  const client = await SessionClient.connect(socket, token)
  const attachments = new Set<Attachment>()
  const pendingSizes = new Map<string, Size>()

  const api = createHostTmuxApi(client, {
    initialSize: (name) => {
      const size = pendingSizes.get(name)
      pendingSizes.delete(name)
      return size
    }
  })

  async function openViewer(name: string, size: Size): Promise<Viewer> {
    const seen: string[] = []
    const listeners: ((data: string) => void)[] = []
    const attachment = await client.attach(
      name,
      (event) => {
        if (event.event !== 'snapshot' && event.event !== 'data' && event.event !== 'respawn') return
        seen.push(event.data)
        for (const listener of listeners) listener(event.data)
      },
      size
    )
    attachments.add(attachment)
    void attachment.closed.then(() => attachments.delete(attachment))
    return {
      onData(listener) {
        for (const data of seen) listener(data)
        listeners.push(listener)
      },
      write: (data) => void client.input(name, data).catch(() => {}),
      resize: (next) => void attachment.resize(next.cols, next.rows).catch(() => {}),
      close: () => attachment.close()
    }
  }

  return createTmuxApiBackend({
    api,
    openViewer,
    prepareCreateSize: (name, size) => pendingSizes.set(name, size),
    async onDispose() {
      for (const attachment of [...attachments]) attachment.close()
      attachments.clear()
      client.close()
      await server.close()
      await removeHostTestDirectory(dir, panePids())
    }
  })
}

defineSessionBackendContract('hostTmuxApi (session host)', makeHostTmuxApiContractBackend, {
  backend: 'host',
  knownGaps
})
