// Independent app process used to interrupt or overlap real launcher handshakes.
import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { findOrStartHost } from '../launcher'
import { SessionClient } from '../client'

async function run(): Promise<void> {
  const [userDataDir, entryPath, marker, pauseMs, phase] = process.argv.slice(2)
  if (phase === 'contend') writeFileSync(marker + '.starting', '1')
  const result = await findOrStartHost({
    userDataDir,
    entryPath,
    ...(process.env.MC_DRIVER_QUARANTINE_TARGET
      ? { recovery: 'quarantine' as const, expectedRecovery: process.env.MC_DRIVER_QUARANTINE_TARGET }
      : {}),
    ...(process.env.MC_DRIVER_RESTORE_ID ? { recovery: { restore: process.env.MC_DRIVER_RESTORE_ID } } : {}),
    ...(process.env.MC_DRIVER_ABANDON_BINDING && process.env.MC_DRIVER_RESTORE_ID
      ? {
          recovery: { abandonRestore: process.env.MC_DRIVER_RESTORE_ID },
          expectedRecovery: process.env.MC_DRIVER_ABANDON_BINDING
        }
      : {}),
    publicationTimeoutMs: Number(process.env.MC_DRIVER_LEASE_MS) || undefined,
    startupTimeoutMs: Number(process.env.MC_DRIVER_STARTUP_TIMEOUT) || undefined,
    connect: async (socket, token, budget) => {
      if (process.env.MC_DRIVER_ABSENT_SOCKET === socket)
        throw Object.assign(new Error('Absent endpoint'), { code: 'ENOENT' })
      const client = await SessionClient.connect(socket, token, undefined, budget)
      if (phase === 'hold-handshake') {
        writeFileSync(marker, String(client.hostInfo.hostPid))
        while (!existsSync(marker + '.resume')) await delay(10)
      } else if (phase && phase !== 'contend') {
        const acknowledge = client.acknowledgePublication.bind(client)
        client.acknowledgePublication = async () => {
          if (phase === 'written') {
            writeFileSync(marker, String(client.hostInfo.hostPid))
            await delay(Number(pauseMs))
          }
          if (phase === 'locked') {
            while (!existsSync(marker + '.locked')) await delay(10)
          }
          return acknowledge()
        }
      } else {
        writeFileSync(marker, String(client.hostInfo.hostPid))
        await delay(Number(pauseMs))
      }
      return client
    }
  })
  if (phase === 'locked') {
    const pane = await result.client.request({
      op: 'create',
      name: 'published_worker',
      cols: 40,
      rows: 6,
      launch: {
        file: process.execPath,
        args: ['-e', 'setInterval(()=>{},60000)'],
        cwd: userDataDir,
        env: {},
        unsetEnv: []
      }
    })
    writeFileSync(marker, JSON.stringify({ state: result.state, workerPid: pane.pid }))
    await delay(Number(pauseMs))
  }
  result.client.close()
  console.log(JSON.stringify({ reused: result.reused, pid: result.state.pid }))
}
// An app event loop stays live while the launcher backs off on its unref’d timer.
const keepAlive = setInterval(() => {}, 10000)
void run()
  .finally(() => clearInterval(keepAlive))
  .catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
