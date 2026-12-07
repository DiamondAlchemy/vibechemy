import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { renderPosixProgram } from '@shared/launch/posix'
import { SessionClient } from '../../sessionhost/client'
import { removeHostTestDirectory, trackPanePids } from '../../sessionhost/fixtures/teardown'
import { startServer } from '../../sessionhost/server'
import type { TmuxApi } from '../SessionManager'
import { createHostTmuxApi } from '../hostTmuxApi'
import * as posix from '../posixBackend'

const probe = `
const { createHash } = require('node:crypto')
const { writeFileSync } = require('node:fs')
const digest = createHash('sha256').update(process.env.MC_FILE_TEST).digest('hex')
writeFileSync(process.argv[2], JSON.stringify([digest, ...process.argv.slice(3)]))
process.stdin.resume()
`
const digest = (value: string): string => createHash('sha256').update(value).digest('hex')

async function checkLaunches(api: TmuxApi, dir: string): Promise<void> {
  const name = 'file_env_' + randomUUID().replace(/-/g, '')
  const script = join(dir, 'program.cjs')
  const output = join(dir, 'result.json')
  const path = join(dir, 'pane-token-file')
  const envFromFile = { MC_FILE_TEST: path }
  const ordinary = renderPosixProgram({
    file: process.execPath,
    args: [script, output, 'one arg'],
    env: {},
    unsetEnv: []
  })
  const result = (): string => (existsSync(output) ? readFileSync(output, 'utf8') : '')
  writeFileSync(script, probe)
  const first = 'fake-first-' + randomUUID()
  const second = 'fake-second-' + randomUUID()
  writeFileSync(path, first)
  try {
    await api.newDetachedSession(name, dir, ordinary, true, envFromFile)
    await expect.poll(result, { timeout: 10_000 }).toBe(JSON.stringify([digest(first), 'one arg']))
    const pane = await api.paneIdentity(name)
    if (!pane) throw new Error('Missing test pane')
    writeFileSync(path, second)
    await api.respawnPane(pane.paneId, dir, ordinary, envFromFile)
    await expect.poll(result, { timeout: 10_000 }).toBe(JSON.stringify([digest(second), 'one arg']))
    const metadata = await api.paneStartCommand(pane.paneId)
    expect(metadata).toContain('MC_FILE_TEST')
    expect(metadata).toContain('pane-token-file')
    const screen = await api.capturePane(name, 20)
    for (const value of [first, second]) {
      expect(metadata).not.toContain(value)
      expect(screen).not.toContain(value)
    }
  } finally {
    if (await api.hasSession(name)) await api.killSession(name)
  }
}

it.skipIf(process.platform === 'win32')(
  'tmux reads the current file on create and in-place respawn',
  async () => {
    if (!/^vibechemy-test-/.test(posix.tmuxSocket())) throw new Error('Private test tmux socket required')
    const dir = mkdtempSync(join(tmpdir(), 'mc-tmux-file-'))
    try {
      await checkLaunches(posix, dir)
    } finally {
      await removeHostTestDirectory(dir)
    }
  },
  30_000
)

it('the session host reads the current file on create and in-place respawn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-fe-'))
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\mc-file-' + randomUUID() : join(dir, 'p', 's')
  const pids = trackPanePids()
  const token = randomUUID()
  const server = await startServer({ socket, token })
  try {
    const client = await SessionClient.connect(socket, token)
    try {
      await checkLaunches(createHostTmuxApi(client), dir)
    } finally {
      client.close()
    }
  } finally {
    await server.close()
    await removeHostTestDirectory(dir, pids())
  }
}, 30_000)
