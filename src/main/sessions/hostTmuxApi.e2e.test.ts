import { removeHostTestDirectory, trackPanePids } from '../sessionhost/fixtures/teardown'
/**
 * End-to-end tests running the real `SessionManager` with `createHostTmuxApi`
 * backed by a live `SessionHost` server and real Node fixture processes — with
 * zero tmux in the path.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePosixCommand } from '@shared/launch/parsePosix'
import { posixShellQuote } from '@shared/launch/posix'
import type { SessionDescription, SessionInfo } from '@shared/sessionhost/protocol'
import type { Preset, SessionRecord } from '@shared/types'
import { PresetRegistry } from '../presets/PresetRegistry'
import { profileLaunchEnv } from '../presets/claudeProfileConfig'
import { SessionClient } from '../sessionhost/client'
import { startServer, type RunningServer } from '../sessionhost/server'
import type { DB } from '../db/database'
import type { ContextProvider } from '../context/ContextProvider'
import type { ActivityLog } from '../activity/ActivityLog'
import { createHostTmuxApi, type HostApiClient } from './hostTmuxApi'
import { SessionManager, type TmuxApi } from './SessionManager'
import { StartupExitError } from './startup'
import type { Headroom } from './headroom'
import type { ClaudeSessionEvidence } from './claudeSession'

const SID = 'ab222222-2222-4222-8222-222222222222'

const AGENT_FIXTURE = `
import { appendFileSync, writeSync } from 'node:fs'

const mode = process.argv[2]
const logFile = process.env.MC_FIXTURE_LOG
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()

function log(entry) {
  if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\\n')
}

if (mode === 'stay') {
  process.stdout.write('WORKER_ALIVE\\r\\n')
  setInterval(() => {}, 1 << 30)
} else if (mode === 'slow-hup') {
  process.on('SIGHUP', () => {
    log({ event: 'hup' })
    setTimeout(() => process.exit(0), 250)
  })
  process.stdout.write('HUP_ARMED\\r\\n')
  setInterval(() => {}, 1 << 30)
} else if (mode === 'die-enospc') {
  writeSync(1, 'ENOSPC: no space left on device\\r\\n')
  process.exit(1)
} else if (mode === 'die-127') {
  writeSync(1, 'custom launcher failed\\r\\n')
  setTimeout(() => process.exit(127), 850)
} else if (mode === 'die-refusal-words') {
  writeSync(1, 'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently\\r\\n')
  process.exit(1)
} else if (mode === 'composer') {
  let buf = ''
  const render = (text) => process.stdout.write('\\x1b[H\\x1b[2J❯ ' + text + '\\r\\n────────────────\\r\\n')
  render('')
  process.stdin.on('data', (chunk) => {
    const s = chunk.toString('utf8')
    for (const ch of s) {
      if (ch === '\\r') {
        const submitted = buf
        buf = ''
        log({ event: 'submitted', text: submitted })
        process.stdout.write('\\x1b[H\\x1b[2JSubmitted: ' + submitted + '\\r\\n❯ \\r\\n────────────────\\r\\n')
      } else {
        buf += ch
      }
    }
    if (!s.includes('\\r')) render(buf)
  })
  setInterval(() => {}, 1 << 30)
} else if (mode === 'trust-then-composer') {
  let stage = 'trust'
  let selected = 0
  let buf = ''
  const renderTrust = () => {
    const opt0 = (selected === 0 ? '❯ ' : '  ') + 'No, exit'
    const opt1 = (selected === 1 ? '❯ ' : '  ') + 'Yes, I trust this folder'
    process.stdout.write(
      '\\x1b[H\\x1b[2JQuick safety check: Is this a project you created or one you trust?\\r\\n' +
        opt0 + '\\r\\n' + opt1 + '\\r\\nEnter to confirm · Esc to cancel\\r\\n'
    )
  }
  const renderComposer = (text) => process.stdout.write('\\x1b[H\\x1b[2J❯ ' + text + '\\r\\n────────────────\\r\\n')
  renderTrust()
  process.stdin.on('data', (chunk) => {
    const s = chunk.toString('utf8')
    if (stage === 'trust') {
      if (s.includes('\\x1b[B') || s.includes('\\x1bOB')) {
        selected = 1
        log({ event: 'trust-down' })
        renderTrust()
      }
      if (s.includes('\\r')) {
        if (selected === 0) {
          log({ event: 'trust-rejected' })
          process.exit(0)
        }
        stage = 'composer'
        log({ event: 'trust-accepted' })
        renderComposer('')
      }
      return
    }
    for (const ch of s) {
      if (ch === '\\r') {
        const submitted = buf
        buf = ''
        log({ event: 'submitted', text: submitted })
        process.stdout.write('\\x1b[H\\x1b[2JSubmitted: ' + submitted + '\\r\\n❯ \\r\\n────────────────\\r\\n')
      } else {
        buf += ch
      }
    }
    if (!s.includes('\\r')) renderComposer(buf)
  })
  setInterval(() => {}, 1 << 30)
}
`

const CLAUDE_FIXTURE_BODY = `
const { appendFileSync, writeSync } = require('node:fs')
const logFile = process.env.MC_CLAUDE_LOG
const cfgDir = process.env.CLAUDE_CONFIG_DIR ?? ''
const storeDir = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? ''
if (logFile) {
  appendFileSync(logFile, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), cfgDir, storeDir }) + '\\n')
}
if (cfgDir.includes('/fail-profile/')) {
  writeSync(1, 'simulated target login crash\\r\\n')
  process.exit(2)
} else {
  if (process.stdin.isTTY) process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdout.write('CLAUDE_READY cfg=' + cfgDir + '\\r\\n❯ \\r\\n────────────────\\r\\n')
  setInterval(() => {}, 1 << 30)
}
`

interface StoredRow extends SessionRecord {
  claudeLaunchArgs: string | null
}

interface RecordedActivity {
  kind: string
  summary: string
  meta?: Record<string, unknown>
}

/** Minimal in-memory DB stub matching `SessionManager`'s SQL statements (native sqlite carries Electron ABI). */
class FakeDb {
  rows = new Map<string, StoredRow>()

  setClaudeLaunchArgs(id: string, value: string | null): void {
    const row = this.rows.get(id)
    if (row) row.claudeLaunchArgs = value
  }

  setStatus(id: string, status: SessionRecord['status']): void {
    const row = this.rows.get(id)
    if (row) row.status = status
  }

  prepare(sql: string): {
    run: (...args: unknown[]) => { changes: number }
    get: (...args: unknown[]) => unknown
    all: () => unknown[]
  } {
    return {
      run: (...args: unknown[]) => {
        if (sql.startsWith('INSERT INTO sessions ')) {
          const row: StoredRow = {
            id: args[0] as string,
            projectId: args[1] as string | null,
            presetId: args[2] as string,
            tmuxName: args[3] as string,
            cwd: args[4] as string,
            title: args[5] as string,
            callsign: args[6] as string | null,
            status: args[7] as SessionRecord['status'],
            createdAt: args[8] as number,
            lastSeenAt: args[9] as number,
            branch: args[10] as string | null,
            originRoot: args[11] as string | null,
            accountEmail: args[12] as string | null,
            accountProfileId: args[13] as string | null,
            claudeSessionId: args[14] as string | null,
            claudeLaunchArgs: args[15] as string | null,
            accountVerifiedAfter: args[16] as number | null,
            accountIdentityUnverified: Boolean(args[17]),
            paneLabel: args[18] as string | null,
            launchPresetId: args[19] as string | null
          }
          this.rows.set(row.id, row)
          return { changes: 1 }
        }
        if (sql.startsWith('UPDATE sessions SET status=?, last_seen_at=? WHERE id=? AND status<>?')) {
          const [status, lastSeenAt, id, prev] = args as [SessionRecord['status'], number, string, string]
          const row = this.rows.get(id)
          if (!row || row.status === prev) return { changes: 0 }
          row.status = status
          row.lastSeenAt = lastSeenAt
          return { changes: 1 }
        }
        if (sql.startsWith('UPDATE sessions SET preset_id=?,')) {
          const [
            presetId,
            accountProfileId,
            accountEmail,
            claudeSessionId,
            claudeLaunchArgs,
            accountVerifiedAfter,
            accountIdentityUnverified,
            paneLabel,
            title,
            launchPresetId,
            lastSeenAt,
            id
          ] = args as [
            string,
            string | null,
            string | null,
            string | null,
            string | null,
            number | null,
            number,
            string | null,
            string,
            string | null,
            number,
            string
          ]
          const row = this.rows.get(id)
          if (!row) return { changes: 0 }
          Object.assign(row, {
            presetId,
            accountProfileId,
            accountEmail,
            claudeSessionId,
            claudeLaunchArgs,
            accountVerifiedAfter,
            accountIdentityUnverified: Boolean(accountIdentityUnverified),
            paneLabel,
            title,
            launchPresetId,
            lastSeenAt
          })
          return { changes: 1 }
        }
        if (sql.startsWith('UPDATE sessions SET account_verified_after=?,')) {
          const [accountVerifiedAfter, accountIdentityUnverified, lastSeenAt, id] = args as [
            number | null,
            number,
            number,
            string
          ]
          const row = this.rows.get(id)
          if (!row) return { changes: 0 }
          row.accountVerifiedAfter = accountVerifiedAfter
          row.accountIdentityUnverified = Boolean(accountIdentityUnverified)
          row.lastSeenAt = lastSeenAt
          return { changes: 1 }
        }
        if (sql.startsWith('UPDATE sessions SET status=?, task_state=?, last_output=?, last_seen_at=?')) {
          const [status, taskState, lastOutput, lastSeenAt, id] = args as [
            SessionRecord['status'],
            SessionRecord['taskState'],
            string,
            number,
            string
          ]
          const row = this.rows.get(id)
          if (!row || row.status !== 'running') return { changes: 0 }
          Object.assign(row, { status, taskState, lastOutput, lastSeenAt })
          return { changes: 1 }
        }
        if (sql.includes("WHERE id=? AND status IN ('running', 'detached')")) {
          const id = args[args.length - 1] as string
          const row = this.rows.get(id)
          if (!row || (row.status !== 'running' && row.status !== 'detached')) return { changes: 0 }
          const setClause = sql.slice('UPDATE sessions SET '.length, sql.indexOf(' WHERE '))
          const cols = setClause.split(',').map((c) => c.trim().split('=')[0])
          cols.forEach((col, i) => {
            if (col === 'task') row.task = args[i] as string | null
            if (col === 'owner') row.owner = args[i] as string | null
            if (col === 'task_state') row.taskState = args[i] as SessionRecord['taskState']
            if (col === 'last_seen_at') row.lastSeenAt = args[i] as number
          })
          return { changes: 1 }
        }
        throw new Error(`Unexpected SQL in FakeDb.run: ${sql}`)
      },
      get: (...args: unknown[]) => {
        if (sql === 'SELECT claude_launch_args AS args FROM sessions WHERE id=?') {
          const row = this.rows.get(args[0] as string)
          return row ? { args: row.claudeLaunchArgs } : undefined
        }
        if (sql.includes(' FROM sessions WHERE id=?')) {
          const row = this.rows.get(args[0] as string)
          return row ? { ...row } : undefined
        }
        if (sql.includes(' FROM sessions WHERE tmux_name=?')) {
          const tmuxName = args[0] as string
          const found = [...this.rows.values()].find((r) => r.tmuxName === tmuxName)
          return found ? { ...found } : undefined
        }
        throw new Error(`Unexpected SQL in FakeDb.get: ${sql}`)
      },
      all: () => {
        if (sql.includes(' FROM sessions')) return [...this.rows.values()].map((r) => ({ ...r }))
        throw new Error(`Unexpected SQL in FakeDb.all: ${sql}`)
      }
    }
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

async function waitFor(probe: () => boolean | Promise<boolean>, label: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 25))
  }
}

describe('SessionManager end-to-end on createHostTmuxApi (no tmux)', { timeout: 30000 }, () => {
  let panePids: () => number[]
  let dir: string
  let socket: string
  let token: string
  let server: RunningServer | undefined
  let client: SessionClient | undefined
  let extraClients: SessionClient[] = []
  let fixturePath: string
  let db: FakeDb
  let activities: RecordedActivity[]

  beforeEach(async () => {
    panePids = trackPanePids()
    dir = mkdtempSync(join(tmpdir(), 'mc-e2e-host-'))
    socket = process.platform === 'win32' ? `\\\\.\\pipe\\vc-e2e-${randomUUID()}` : join(dir, 'p', 's')
    token = randomUUID()
    server = undefined
    client = undefined
    extraClients = []
    server = await startServer({ socket, token })
    client = await SessionClient.connect(socket, token)
    fixturePath = join(dir, 'agent.mjs')
    writeFileSync(fixturePath, AGENT_FIXTURE, 'utf8')
    db = new FakeDb()
    activities = []
  })

  afterEach(async () => {
    for (const c of extraClients) c.close()
    client?.close()
    await server?.close()
    await removeHostTestDirectory(dir, panePids())
  })

  function makeManager(
    presetsList: Preset[],
    api: TmuxApi = createHostTmuxApi(client!)
  ): { manager: SessionManager; api: TmuxApi } {
    const manager = new SessionManager(
      db as unknown as DB,
      PresetRegistry.from(presetsList),
      api,
      { prepare: async () => {} } as unknown as ContextProvider,
      () => Date.now(),
      join(dir, 'worktrees'),
      {
        record: (event: RecordedActivity) => {
          activities.push(event)
        }
      } as unknown as ActivityLog
    )
    manager.startupOverrides = { durationMs: 300, pollMs: 100 }
    manager.paneStableOverrides = { floorMs: 120, pollMs: 80, maxWaitMs: 4000 }
    manager.headroom = async () => null as unknown as Headroom
    return { manager, api }
  }

  it('sends the current Windows Path on create and respawn and respects explicit overrides', async () => {
    const env: NodeJS.ProcessEnv = { Path: 'first' }
    const api = createHostTmuxApi(client!, { platform: 'win32', env })
    const command = [process.execPath, fixturePath, 'stay'].map(posixShellQuote).join(' ')
    const name = 'path_test'
    const describe = (): Promise<SessionDescription> => client!.request({ op: 'describe', name })
    await api.newDetachedSession(name, dir, command, true)
    expect((await describe()).launch.env).toEqual({ Path: 'first' })
    const pane = (await api.paneIdentity(name))!.paneId
    env.Path = 'second'
    await api.respawnPane(pane, dir, command)
    expect((await describe()).launch.env).toEqual({ Path: 'second' })
    await api.respawnPane(pane, dir, 'env pAtH=explicit ' + command)
    expect((await describe()).launch.env).toEqual({ pAtH: 'explicit' })
    await api.respawnPane(pane, dir, 'env -u PaTh ' + command)
    expect((await describe()).launch).toMatchObject({ env: {}, unsetEnv: ['PaTh'] })
  })

  it('spawns with startup verification, checks live output, and kills cleanly', async () => {
    const { manager, api } = makeManager([
      { id: 'worker', name: 'Worker', command: process.execPath, args: [fixturePath, 'stay'], env: {} }
    ])

    expect(await api.hasTmux()).toBe(true)
    const row = await manager.spawn('worker', dir, null)
    expect(row.status).toBe('running')
    expect(await api.hasSession(row.tmuxName)).toBe(true)
    expect(await api.isPaneLive(row.tmuxName)).toBe(true)

    await waitFor(async () => (await api.capturePane(row.tmuxName, 20)).includes('WORKER_ALIVE'), 'WORKER_ALIVE')
    const ident = await api.paneIdentity(row.tmuxName)
    expect(ident).not.toBeNull()
    expect(ident!.paneId).toMatch(/^%\d+$/)
    expect(ident!.pid).toBeGreaterThan(0)

    await manager.kill(row.id)
    expect(await api.hasSession(row.tmuxName)).toBe(false)
    expect(await api.isPaneLive(row.tmuxName)).toBe(false)
    expect(manager.rowById(row.id)?.status).toBe('exited')
    expect(ident!.pid).not.toBeNull()
    await waitFor(() => !pidAlive(ident!.pid!), 'killed pid to exit')
  })

  it('keeps file contents out of the host request, failed row and activity record', async () => {
    const key = join(dir, 'key')
    const missing = join(dir, 'missing')
    const fake = 'obvious-fake-partial-read'
    writeFileSync(key, fake)
    const files = { MC_FIRST: key, MC_SECOND: missing }
    const requests: string[] = []
    const api = createHostTmuxApi({
      request: (command) => {
        requests.push(JSON.stringify(command))
        return client!.request(command)
      }
    })
    const { manager } = makeManager(
      [
        {
          id: 'lead',
          name: 'Lead',
          command: process.execPath,
          args: [fixturePath, 'stay'],
          env: {},
          envFromFile: files
        }
      ],
      api
    )
    await expect(manager.spawn('lead', dir, null)).rejects.toMatchObject({ code: 'env-from-file' })
    const row = [...db.rows.values()][0]
    expect(row.status).toBe('failed')
    expect(row.lastOutput).toContain('MC_SECOND: ' + missing)
    const create = requests.map((line) => JSON.parse(line)).find((cmd) => cmd.op === 'create')
    expect(create.launch.envFromFile).toEqual(files)
    expect(activities.at(-1)).toMatchObject({ kind: 'spawn_failed', meta: { kind: 'env-from-file' } })
    expect(JSON.stringify([requests, row, activities])).not.toContain(fake)
  })

  it('captures startup output and classifies failure when a program dies at startup', async () => {
    const { manager, api } = makeManager([
      { id: 'dies-disk', name: 'Dies Disk', command: process.execPath, args: [fixturePath, 'die-enospc'], env: {} },
      { id: 'dies-127', name: 'Dies 127', command: process.execPath, args: [fixturePath, 'die-127'], env: {} }
    ])

    // Use the actual app window: ConPTY drains output for one second after native exit.
    manager.startupOverrides = {}
    await expect(manager.spawn('dies-disk', dir, null)).rejects.toThrow(StartupExitError)
    const failedDisk = [...db.rows.values()].find((r) => r.presetId === 'dies-disk')!
    expect(failedDisk.status).toBe('failed')
    expect(failedDisk.lastOutput).toContain('ENOSPC: no space left on device')
    expect(failedDisk.lastOutput).toMatch(/Pane is dead \(status 1, /)
    expect(await api.hasSession(failedDisk.tmuxName)).toBe(false)
    expect(activities.at(-1)).toMatchObject({ kind: 'spawn_failed', meta: { kind: 'disk' } })

    await expect(manager.spawn('dies-127', dir, null)).rejects.toThrow(StartupExitError)
    const failed127 = [...db.rows.values()].find((r) => r.presetId === 'dies-127')!
    expect(failed127.status).toBe('failed')
    expect(failed127.lastOutput).toMatch(/Pane is dead \(status 127, /)
    expect(activities.at(-1)).toMatchObject({ kind: 'spawn_failed', meta: { kind: 'cli-missing' } })
  })

  it("never reads a program's own output as a launcher refusal, on this host's platform", async () => {
    const { manager } = makeManager([
      { id: 'says-it', name: 'Says It', command: process.execPath, args: [fixturePath, 'die-refusal-words'], env: {} }
    ])
    manager.startupOverrides = {}
    await expect(manager.spawn('says-it', dir, null)).rejects.toThrow(StartupExitError)
    const failed = [...db.rows.values()].find((r) => r.presetId === 'says-it')!
    expect(failed.lastOutput).toContain('Cannot start the .cmd launcher') // the words were printed
    const last = activities.at(-1)!
    expect(last).toMatchObject({ kind: 'spawn_failed' })
    expect(last.meta).not.toMatchObject({ kind: 'launcher-refused' })
    expect(last.summary).not.toContain('Cannot start the .cmd launcher')
  })

  it('classifies a missing executable as cli-missing and leaves no session behind', async () => {
    const missingBin = join(dir, 'no-such-agent-cli')
    const { manager, api } = makeManager([{ id: 'missing', name: 'Missing', command: missingBin, args: [], env: {} }])

    await expect(manager.spawn('missing', dir, null)).rejects.toThrow(/command not found.*status 127/)
    const row = [...db.rows.values()].find((r) => r.presetId === 'missing')!
    expect(row.status).toBe('failed')
    expect(row.lastOutput).toContain('command not found')
    expect(row.lastOutput).toContain('status 127')
    expect(await api.hasSession(row.tmuxName)).toBe(false)
    expect(activities.at(-1)).toMatchObject({ kind: 'spawn_failed', meta: { kind: 'cli-missing' } })
  })

  it('delivers a prompt to a composer-like fixture and gets submitted', async () => {
    const logFile = join(dir, 'composer.jsonl')
    const { manager, api } = makeManager([
      {
        id: 'composer',
        name: 'Composer',
        command: process.execPath,
        args: [fixturePath, 'composer'],
        env: { MC_FIXTURE_LOG: logFile }
      }
    ])

    const row = await manager.spawn('composer', dir, null)
    await waitFor(async () => (await api.capturePane(row.tmuxName, 20)).includes('❯'), 'composer prompt')
    const result = await api.sendKeys(row.tmuxName, 'ship the host adapter')
    expect(result).toEqual({ delivery: 'submitted' })

    const events = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; text?: string })
    expect(events).toContainEqual({ event: 'submitted', text: 'ship the host adapter' })
  })

  it('answers a trust dialog with sendKey and submits the opening prompt', async () => {
    const logFile = join(dir, 'trust.jsonl')
    const { manager, api } = makeManager([
      {
        id: 'trusty',
        name: 'Trusty',
        command: process.execPath,
        args: [fixturePath, 'trust-then-composer'],
        env: { MC_FIXTURE_LOG: logFile }
      }
    ])

    const row = await manager.spawn('trusty', dir, null)
    await waitFor(async () => (await api.capturePane(row.tmuxName, 25)).includes('Quick safety check'), 'trust dialog')

    const result = await manager.sendOpeningPrompt(row.tmuxName, 'hello after trust')
    expect(result).toEqual({ delivery: 'submitted' })

    const events = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; text?: string })
    expect(events).toEqual([
      { event: 'trust-down' },
      { event: 'trust-accepted' },
      { event: 'submitted', text: 'hello after trust' }
    ])
  })

  // POSIX shebang executable named `.../claude` exercises `isClaudeCli(preset.command)` on real SessionManager.switchAccount.
  // On Windows, `isClaudeCli` only recognizes bare `claude` or `.../claude` (forward slash, no `.exe`) and CreateProcessW does not run shebang scripts.
  it.skipIf(process.platform === 'win32')(
    'runs account switch with respawn, recovered arguments, and rollback on startup failure',
    async () => {
      const claudeLog = join(dir, 'claude.jsonl')
      const fakeClaude = join(dir, 'claude')
      writeFileSync(fakeClaude, `#!${process.execPath}\n${CLAUDE_FIXTURE_BODY}`, 'utf8')
      chmodSync(fakeClaude, 0o755)
      const profileBase = join(dir, 'mc-profiles')

      const baseWorker: Preset = {
        id: 'claude-opus',
        name: 'Claude',
        command: fakeClaude,
        args: ['--model', 'opus'],
        env: { MC_CLAUDE_LOG: claudeLog }
      }
      const p1Preset: Preset = {
        ...baseWorker,
        id: 'profile-p1',
        name: 'Account 1',
        claudeProfileId: 'p1',
        env: { MC_CLAUDE_LOG: claudeLog, ...profileLaunchEnv(profileBase, 'p1') }
      }
      const p2Preset: Preset = {
        ...baseWorker,
        id: 'profile-p2',
        name: 'Account 2',
        claudeProfileId: 'p2',
        env: { MC_CLAUDE_LOG: claudeLog, ...profileLaunchEnv(profileBase, 'p2') }
      }
      const failPreset: Preset = {
        ...baseWorker,
        id: 'profile-fail-profile',
        name: 'Failing Account',
        claudeProfileId: 'fail-profile',
        env: { MC_CLAUDE_LOG: claudeLog, ...profileLaunchEnv(profileBase, 'fail-profile') }
      }

      const { manager, api } = makeManager([baseWorker, p1Preset, p2Preset, failPreset])
      manager.claudeHome = dir
      manager.prepareClaudeProfile = async (id) => profileLaunchEnv(profileBase, id)
      manager.trustClaudeFolder = async () => false
      manager.refreshClaudeIdentity = async () => Date.now()
      manager.claudeLoginStatus = async () => 'signed-in'
      manager.hasClaudeTranscript = async () => true
      manager.discoverClaudeConversation = async (_row, pid): Promise<ClaudeSessionEvidence> => ({
        sessionId: SID,
        state: 'idle',
        pid
      })

      const readStarts = (): Array<{ pid: number; argv: string[]; cfgDir: string; storeDir: string }> => {
        if (!existsSync(claudeLog)) return []
        const raw = readFileSync(claudeLog, 'utf8').trim()
        if (!raw) return []
        return raw
          .split('\n')
          .map((line) => JSON.parse(line) as { pid: number; argv: string[]; cfgDir: string; storeDir: string })
      }

      // 1. Spawn on p1 with custom `--model sonnet` override and wait for the process to initialize.
      const row = await manager.spawn('profile-p1', dir, null, { argsOverride: ['--model', 'sonnet'] })
      const before = await api.paneIdentity(row.tmuxName)
      expect(before).not.toBeNull()
      expect(before!.pid).toBeGreaterThan(0)
      await waitFor(() => readStarts().length >= 1, 'initial claude start')
      expect(readStarts()[0].cfgDir).toBe(profileLaunchEnv(profileBase, 'p1').CLAUDE_CONFIG_DIR)
      expect(readStarts()[0].argv.slice(0, 2)).toEqual(['--model', 'sonnet'])

      // 2. Wipe saved `claude_launch_args` so switchAccount MUST recover args via `paneStartCommand` (`describe`).
      db.setClaudeLaunchArgs(row.id, null)
      const switched = await manager.switchAccount(row.id, 'p2')
      expect(switched).toMatchObject({ ok: true, conversationId: SID, picker: false })

      const afterSwitch = await api.paneIdentity(row.tmuxName)
      expect(afterSwitch?.paneId).toBe(before!.paneId)
      expect(afterSwitch?.pid).toBeGreaterThan(0)
      expect(afterSwitch?.pid).not.toBe(before!.pid)

      await waitFor(() => readStarts().length >= 2, 'second claude start')
      const second = readStarts()[1]
      expect(second.cfgDir).toBe(profileLaunchEnv(profileBase, 'p2').CLAUDE_CONFIG_DIR)
      expect(second.argv).toEqual(['--model', 'sonnet', '--resume', SID])

      // 3. Switch to `fail-profile`: fixture exits 2 at startup -> SessionManager rolls back to `p2` in place.
      const failed = await manager.switchAccount(row.id, 'fail-profile')
      expect(failed).toMatchObject({ ok: false, rolledBack: true })
      expect(await api.isPaneLive(row.tmuxName)).toBe(true)

      await waitFor(() => readStarts().length >= 4, 'rollback claude start')
      const starts = readStarts()
      expect(starts[2].cfgDir).toBe(profileLaunchEnv(profileBase, 'fail-profile').CLAUDE_CONFIG_DIR)
      expect(starts[3].cfgDir).toBe(profileLaunchEnv(profileBase, 'p2').CLAUDE_CONFIG_DIR)
      expect(starts[3].argv).toEqual(['--model', 'sonnet', '--resume', SID])
      const afterRollback = await api.paneIdentity(row.tmuxName)
      expect(afterRollback?.paneId).toBe(before!.paneId)
      expect(afterRollback?.pid).toBe(starts[3].pid)
    }
  )

  it('reconciles live sessions and adopts rows after a client disconnects and reconnects', async () => {
    const marker = String.raw`C:\agent data\first pane`
    const presets: Preset[] = [
      { id: 'worker', name: 'Worker', command: process.execPath, args: [fixturePath, 'stay', marker], env: {} }
    ]
    const { manager: m1, api: api1 } = makeManager(presets)

    const a = await m1.spawn('worker', dir, null)
    const b = await m1.spawn('worker', dir, null)
    const pidA = (await api1.paneIdentity(a.tmuxName))!.pid
    const pidB = (await api1.paneIdentity(b.tmuxName))!.pid
    expect(pidA).toBeGreaterThan(0)
    expect(pidB).toBeGreaterThan(0)

    // Simulate app restart: disconnect the first client while the host server stays alive.
    client!.close()
    db.setStatus(a.id, 'detached')
    db.setStatus(b.id, 'detached')

    const client2 = await SessionClient.connect(socket, token)
    extraClients.push(client2)
    const api2 = createHostTmuxApi(client2)
    // Add an orphan mc_* session directly on the host to verify orphan reporting too.
    await client2.request({
      op: 'create',
      name: 'mc_orphan_worker_12345678',
      cols: 80,
      rows: 24,
      launch: { file: process.execPath, args: [fixturePath, 'stay'], cwd: dir, env: {}, unsetEnv: [] }
    })

    const { manager: m2 } = makeManager(presets, api2)
    const rec = await m2.reconcile()
    expect(rec.ok).toBe(true)
    expect(rec.missing).toEqual([])
    expect(rec.reattached.map((r) => r.id).sort()).toEqual([a.id, b.id].sort())
    expect(rec.orphans).toContain('mc_orphan_worker_12345678')

    // Original OS processes survived the client reconnect intact, and `paneStartCommand`
    // comes from the host's `describe` op with no local state on the new client.
    const identA2 = await api2.paneIdentity(a.tmuxName)
    const identB2 = await api2.paneIdentity(b.tmuxName)
    expect(identA2?.pid).toBe(pidA)
    expect(identB2?.pid).toBe(pidB)
    const startCmdA = await api2.paneStartCommand(identA2!.paneId)
    expect(parsePosixCommand(JSON.parse(startCmdA))).toMatchObject({
      ok: true,
      spec: { cwd: dir, file: process.execPath, args: [fixturePath, 'stay', marker] }
    })
    expect(
      m2
        .list()
        .map((r) => r.id)
        .sort()
    ).toEqual([a.id, b.id].sort())
    expect(existsSync(dir)).toBe(true)
  })

  it('enforces adapter guarantees: refused launch syntax, failed census, socket name, and empty sendKeysNoEnter', async () => {
    const notices: Array<{ target: string; notice: string }> = []
    const api = createHostTmuxApi(client!, {
      socket: 'initial-socket',
      onNotice: (target, notice) => notices.push({ target, notice })
    })

    expect(api.tmuxSocket()).toBe('initial-socket')
    api.setTmuxSocket('custom-socket')
    expect(api.tmuxSocket()).toBe('custom-socket')
    await expect(api.configureServer()).resolves.toBeUndefined()
    await expect(api.cancelCopyMode('anything')).resolves.toBeUndefined()

    // Parser refuses non-canonical shell syntax with an explicit reason and never falls back.
    await expect(api.newDetachedSession('bad_shell', dir, 'echo hi | cat', false)).rejects.toThrow(
      /Refused launch command:/
    )
    expect(await api.hasSession('bad_shell')).toBe(false)

    // `paneStartCommand` and `respawnPane` require an exact `%<serial>` pane id.
    await expect(api.paneStartCommand('not_a_pane')).rejects.toThrow('An exact tmux pane id is required')
    await expect(api.respawnPane('not_a_pane', dir, `${posixShellQuote(process.execPath)} -e 0`)).rejects.toThrow(
      'An exact tmux pane id is required'
    )

    // `sendKeysNoEnter` keeps its early return for empty text even for a nonexistent target.
    await expect(api.sendKeysNoEnter('no_such_session', '')).resolves.toBeUndefined()

    // Picker notice (`printf '%s\n' '...'; ...`) is forwarded via `onNotice` and the program launches cleanly.
    const noticeCmd = `printf '%s\\n' 'pick a session'; ${posixShellQuote(process.execPath)} ${posixShellQuote(fixturePath)} stay`
    await api.newDetachedSession('with_notice', dir, noticeCmd, false)
    expect(notices).toEqual([{ target: 'with_notice', notice: 'pick a session' }])
    expect(await api.listSessions()).toContain('with_notice')

    const inputCensus = await api.listInputPanes()
    expect(inputCensus.ok).toBe(true)
    if (inputCensus.ok) {
      expect(inputCensus.live).toContain('with_notice')
      expect(inputCensus.activePids.get('with_notice')).toBeGreaterThan(0)
    }

    // A failed census returns `{ ok: false, error }`, never an empty list; `hasTmux` returns false.
    const deadClient = await SessionClient.connect(socket, token)
    deadClient.close()
    const deadApi = createHostTmuxApi(deadClient)
    expect(await deadApi.hasTmux()).toBe(false)
    const failedLive = await deadApi.listLiveSessions()
    expect(failedLive.ok).toBe(false)
    const failedInput = await deadApi.listInputPanes()
    expect(failedInput.ok).toBe(false)
  })

  it('does not count stopping sessions as live in isPaneLive, listLiveSessions, or listInputPanes', async () => {
    const rows: SessionInfo[] = [
      {
        name: 'live_one',
        serial: 1,
        pid: 1001,
        dead: false,
        exitCode: null,
        signal: null,
        cols: 80,
        rows: 24,
        viewers: 0,
        createdAt: 1
      },
      {
        name: 'stopping_one',
        serial: 2,
        pid: 1002,
        dead: false,
        stopping: true,
        exitCode: null,
        signal: null,
        cols: 80,
        rows: 24,
        viewers: 0,
        createdAt: 2
      },
      {
        name: 'dead_one',
        serial: 3,
        pid: 1003,
        dead: true,
        exitCode: 0,
        signal: null,
        cols: 80,
        rows: 24,
        viewers: 0,
        createdAt: 3
      }
    ]
    const stubClient: HostApiClient = {
      request: (async (cmd: { op: string }) => {
        if (cmd.op === 'census') return rows
        throw new Error(`Unexpected op: ${cmd.op}`)
      }) as HostApiClient['request']
    }
    const stubApi = createHostTmuxApi(stubClient)

    expect(await stubApi.isPaneLive('live_one')).toBe(true)
    expect(await stubApi.isPaneLive('stopping_one')).toBe(false)
    expect(await stubApi.isPaneLive('%2')).toBe(false)
    expect(await stubApi.isPaneLive('dead_one')).toBe(false)

    const liveCensus = await stubApi.listLiveSessions()
    expect(liveCensus).toEqual({ ok: true, live: ['live_one'] })

    const inputCensus = await stubApi.listInputPanes()
    expect(inputCensus.ok).toBe(true)
    if (inputCensus.ok) {
      expect(inputCensus.live).toEqual(['live_one'])
      expect([...inputCensus.activePids.entries()]).toEqual([['live_one', 1001]])
    }
  })

  it.skipIf(process.platform === 'win32')(
    'excludes a live host session from liveness censuses while kill is waiting on hangup',
    async () => {
      const logFile = join(dir, 'slow-hup.jsonl')
      const { manager, api } = makeManager([
        {
          id: 'slow-hup',
          name: 'Slow HUP',
          command: process.execPath,
          args: [fixturePath, 'slow-hup'],
          env: { MC_FIXTURE_LOG: logFile }
        }
      ])

      const row = await manager.spawn('slow-hup', dir, null)
      await waitFor(async () => (await api.capturePane(row.tmuxName, 20)).includes('HUP_ARMED'), 'HUP_ARMED')
      expect(await api.isPaneLive(row.tmuxName)).toBe(true)

      const killing = api.killSession(row.tmuxName)
      try {
        await waitFor(async () => {
          const info = (await client!.request({ op: 'census' })).find((s) => s.name === row.tmuxName)
          return info?.stopping === true
        }, 'session marked stopping in host census')

        expect(await api.isPaneLive(row.tmuxName)).toBe(false)
        const live = await api.listLiveSessions()
        expect(live).toEqual({ ok: true, live: [] })
        const input = await api.listInputPanes()
        expect(input.ok).toBe(true)
        if (input.ok) {
          expect(input.live).toEqual([])
          expect(input.activePids.size).toBe(0)
        }
      } finally {
        await killing
      }
      expect(await api.hasSession(row.tmuxName)).toBe(false)
    }
  )
})
