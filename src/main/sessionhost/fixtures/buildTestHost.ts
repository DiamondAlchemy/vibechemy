import { once } from 'node:events'
import { createServer, type AddressInfo, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll } from 'vitest'

const peers = new Set<Socket>()
export const testHostOwner = createServer((peer) => {
  peers.add(peer)
  // Killing a host can reset this liveness connection instead of sending EOF.
  peer.on('error', () => peer.destroy())
  peer.unref()
  peer.once('close', () => peers.delete(peer))
})
afterAll(async () => {
  for (const peer of peers) peer.destroy()
  if (testHostOwner.listening) await new Promise<void>((done) => testHostOwner.close(() => done()))
})

export async function buildTestHost(outfile: string, ownerPort?: number): Promise<string> {
  if (ownerPort === undefined) {
    if (!testHostOwner.listening) {
      testHostOwner.listen(0, '127.0.0.1')
      await once(testHostOwner, 'listening')
      testHostOwner.unref()
    }
    ownerPort = (testHostOwner.address() as AddressInfo).port
  }
  await build({
    entryPoints: [fileURLToPath(new URL('./ownedHost.ts', import.meta.url))],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    packages: 'external',
    tsconfig: 'tsconfig.node.json',
    define: { TEST_RUNNER_PORT: String(ownerPort) }
  })
  return outfile
}
