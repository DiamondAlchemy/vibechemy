import { removeHostTestDirectory, trackPanePids } from '../../sessionhost/fixtures/teardown'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionClient, type Attachment } from '../../sessionhost/client'
import { startServer } from '../../sessionhost/server'
import type { Launch as HostLaunch, SessionInfo } from '../../../shared/sessionhost/protocol'
import type { ContractBackend, Launch, Viewer } from './types'

const hostLaunch = (launch: Launch): HostLaunch => ({ ...launch, unsetEnv: [] })

/**
 * The contract backend over the session host, as the app will reach it: a real host server on a
 * private socket (a named pipe on Windows), driven only through `SessionClient`. It maps nothing:
 * the host's own answers and errors reach the contract. A viewer is one attach stream that
 * carries its own size; the host sizes the program to the smallest viewer.
 */
export async function createHostBackend(): Promise<ContractBackend> {
  const dir = mkdtempSync(join(tmpdir(), 'vc-host-'))
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\vc-contract-${randomUUID()}` : join(dir, 'p', 's')
  const token = randomUUID()
  const panePids = trackPanePids()
  const server = await startServer({ socket, token })
  const client = await SessionClient.connect(socket, token)
  const attachments = new Set<Attachment>()

  async function find(name: string): Promise<SessionInfo | undefined> {
    return (await client.request({ op: 'census' })).find((s) => s.name === name)
  }

  return {
    async create(name, launch, size) {
      await client.request({ op: 'create', name, ...size, launch: hostLaunch(launch) })
    },
    release: async (name) => void (await client.request({ op: 'release', name })),
    respawn: async (name, launch) => void (await client.request({ op: 'respawn', name, launch: hostLaunch(launch) })),
    kill: async (name) => void (await client.request({ op: 'kill', name })),
    async identity(name) {
      const info = await find(name)
      return info ? { id: String(info.serial), pid: info.pid ?? 0 } : null
    },
    has: async (name) => (await find(name)) !== undefined,
    isLive: async (name) => (await find(name))?.dead === false,
    async census() {
      return (await client.request({ op: 'census' })).filter((s) => !s.dead).map((s) => s.name)
    },
    paste: async (name, text) => void (await client.request({ op: 'paste', name, text })),
    key: async (name, keyName) => void (await client.request({ op: 'key', name, key: keyName })),
    capture: (name, historyLines) => client.request({ op: 'capture', name, history: historyLines }),
    async openViewer(name, size): Promise<Viewer> {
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
        resize: ({ cols, rows }) => void attachment.resize(cols, rows).catch(() => {}),
        close: () => attachment.close()
      }
    },
    async dispose() {
      for (const attachment of [...attachments]) attachment.close()
      attachments.clear()
      client.close()
      await server.close()
      await removeHostTestDirectory(dir, panePids())
    }
  }
}
