/**
 * Real-app round-trip tests for `parsePosixCommand`.
 *
 * Exercises the exact same live main-process call paths as `equivalence.test.ts`
 * (`PresetRegistry`, `SessionManager.spawn`, `switchAccount`, `revive`, `reopen`,
 * `ControlPlane.spawnWorker`, and `tmux.newDetachedSession` / `respawnPane` with
 * mocked `execFile`), verifying that EVERY real pane launch string the app builds
 * today:
 *   1. parses cleanly via `parsePosixCommand(actual)` -> `{ ok: true, spec }`,
 *   2. recovers a `LaunchSpec` deeply equal to `buildLaunchSpec(...)`, and
 *   3. re-renders via `renderPosixCommand(spec)` back to `actual` byte for byte.
 *
 * The parser must also refuse tmux’s internal bootstrap sleeper, `exec /bin/sleep 2147483647`.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Preset, SessionRecord } from '@shared/types'
import type { SandboxLevel } from '@shared/agents/sandbox'
import { presetsFromCustomAgents } from '@shared/agents/custom'
import { DEFAULT_OPENCODE_MODELS, presetsFromModels } from '@shared/agents/opencode'
import { personalAgentPreset } from '@shared/agents/personalAgent'
import { codexModelArgs } from '@shared/agents/models'
import { CLAUDE_PICKER_NOTICE, claudeConversationArgs } from '@shared/sessions/claudeSwitch'
import { saveClaudeOverrides, saveLegacyClaudeOverrides } from '@shared/sessions/claudeLaunch'
import { parsePosixCommand } from '@shared/launch/parsePosix'
import { PresetRegistry } from '../PresetRegistry'
import { SEED_PRESETS } from '../seeds'
import { profileLaunchEnv } from '../claudeProfileConfig'
import { presetsFromProfiles } from '../profilePresets'
import {
  codexOrchestratorPreset,
  fableOrchestratorPreset,
  grokOrchestratorPreset,
  opencodeOrchestratorPresets,
  orchestratorPreset
} from '../../orchestrator/setup'
import { SessionManager, type TmuxApi } from '../../sessions/SessionManager'
import { ControlPlane } from '../../control/ControlPlane'
import type { DB } from '../../db/database'
import type { ContextProvider } from '../../context/ContextProvider'
import type { ActivityLog } from '../../activity/ActivityLog'
import type { MergeService } from '../../git/MergeService'
import type { ProjectStore } from '../../projects/ProjectStore'
import type { Headroom } from '../../sessions/headroom'
import type { ClaudeSessionEvidence } from '../../sessions/claudeSession'
import { buildLaunchSpec, renderPosixCommand, type LaunchSpec } from './index'

const execMock = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(execMock, { [Symbol.for('nodejs.util.promisify.custom')]: execMock })
}))

import * as tmux from '../../sessions/posixBackend'

const SID = 'ab222222-2222-4222-8222-222222222222'
const PROFILE_BASE = '/home/tester/.vibechemy'

interface StoredRow extends SessionRecord {
  claudeLaunchArgs: string | null
}

/**
 * Minimal pure-JS in-memory DB stub mirroring the SQL queries executed by
 * `SessionManager` (`src/main/sessions/SessionManager.ts:336,380,409,440,490,579,646,700,794,901`).
 */
class FakeDb {
  rows = new Map<string, StoredRow>()

  setClaudeLaunchArgs(id: string, value: string | null): void {
    const row = this.rows.get(id)
    if (row) row.claudeLaunchArgs = value
  }

  setAccountProfileId(id: string, value: string | null): void {
    const row = this.rows.get(id)
    if (row) row.accountProfileId = value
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
        throw new Error(`Unexpected SQL in FakeDb.get: ${sql}`)
      },
      all: () => {
        if (sql.includes(' FROM sessions')) return [...this.rows.values()].map((r) => ({ ...r }))
        throw new Error(`Unexpected SQL in FakeDb.all: ${sql}`)
      }
    }
  }
}

function capturedTmuxCommands(): string[] {
  return execMock.mock.calls
    .map((call) => call[1] as string[])
    .filter((args) => args.includes('new-session') || args.includes('respawn-pane'))
    .map((args) => args.at(-1)!)
}

function lastRealTmuxCommand(): string {
  const real = capturedTmuxCommands().filter((cmd) => !cmd.endsWith(' && exec /bin/sleep 2147483647'))
  if (real.length === 0) throw new Error('No tmux launch command captured')
  return real[real.length - 1]
}

function assertRealStringRoundTrips(actual: string, expectedSpec: LaunchSpec): void {
  const parsed = parsePosixCommand(actual)
  if (expectedSpec.envFromFile) {
    // The adapter takes these references separately. Its strict parser must refuse the tmux-only wrapper.
    expect(parsed.ok).toBe(false)
    expect(actual).toBe(renderPosixCommand(expectedSpec))
    return
  }
  expect(parsed, `Failed to parse real launch string: ${actual}`).toEqual({ ok: true, spec: expectedSpec })
  if (parsed.ok) {
    expect(renderPosixCommand(parsed.spec)).toBe(actual)
  }
}

interface Harness {
  db: FakeDb
  presets: PresetRegistry
  manager: SessionManager
  control: ControlPlane
  isPaneLive: ReturnType<typeof vi.fn<TmuxApi['isPaneLive']>>
  paneStartCommand: ReturnType<typeof vi.fn<TmuxApi['paneStartCommand']>>
  discoverClaudeConversation: ReturnType<typeof vi.fn<SessionManager['discoverClaudeConversation']>>
  hasClaudeTranscript: ReturnType<typeof vi.fn<(profileId: string | null, id: string) => Promise<boolean>>>
}

function makeHarness(presetList: Preset[]): Harness {
  const db = new FakeDb()
  const presets = PresetRegistry.from(presetList)
  const isPaneLive = vi.fn<TmuxApi['isPaneLive']>(async () => true)
  const paneStartCommand = vi.fn<TmuxApi['paneStartCommand']>(async () => '')

  const tmuxAdapter: TmuxApi = {
    ...tmux,
    newDetachedSession: tmux.newDetachedSession,
    respawnPane: tmux.respawnPane,
    isPaneLive,
    paneStartCommand,
    capturePane: vi.fn<TmuxApi['capturePane']>(async () => ''),
    releaseStartupOutput: vi.fn<TmuxApi['releaseStartupOutput']>(async () => {}),
    paneIdentity: vi.fn<TmuxApi['paneIdentity']>(async () => ({ paneId: '%1', pid: 4242 })),
    hasSession: vi.fn<TmuxApi['hasSession']>(async () => true),
    killSession: vi.fn<TmuxApi['killSession']>(async () => {}),
    sendKey: vi.fn<TmuxApi['sendKey']>(async () => {}),
    listLiveSessions: vi.fn<TmuxApi['listLiveSessions']>(async () => ({ ok: true, live: [] }))
  }

  const manager = new SessionManager(
    db as unknown as DB,
    presets,
    tmuxAdapter,
    { prepare: async () => {} } as unknown as ContextProvider,
    () => 1_700_000_000_000,
    '/tmp/mc-unused-worktrees',
    { record: () => {} } as unknown as ActivityLog
  )
  manager.startupOverrides = { durationMs: 0 }
  manager.claudeHome = '/home/tester'
  manager.prepareClaudeProfile = async (id) => profileLaunchEnv(PROFILE_BASE, id)
  manager.trustClaudeFolder = async () => false
  manager.refreshClaudeIdentity = async () => 1_700_000_000_000
  manager.claudeLoginStatus = async () => 'signed-in'
  manager.headroom = async () => null as unknown as Headroom
  const hasClaudeTranscript = vi.fn(async () => true)
  manager.hasClaudeTranscript = hasClaudeTranscript
  const discoverClaudeConversation = vi.fn(
    async (): Promise<ClaudeSessionEvidence> => ({ sessionId: SID, state: 'idle', pid: 4242 })
  )
  manager.discoverClaudeConversation = discoverClaudeConversation

  const control = new ControlPlane(
    manager,
    {} as unknown as MergeService,
    { getProject: () => undefined, listProjects: () => [] } as unknown as ProjectStore,
    () => {}
  )

  return {
    db,
    presets,
    manager,
    control,
    isPaneLive,
    paneStartCommand,
    discoverClaudeConversation,
    hasClaudeTranscript
  }
}

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  execMock.mockReset().mockResolvedValue({ stdout: '', stderr: '' })
})

describe('parsePosixCommand on every real string the app produces', () => {
  it('parses and byte-exact re-renders all seed, orchestrator, personal-agent, OpenCode, and custom presets', async () => {
    const customPresets: Preset[] = [
      ...presetsFromCustomAgents([
        { id: 'custom-aider', label: 'Aider', command: 'aider --model sonnet --no-auto-commits' }
      ]),
      {
        id: 'custom-tool',
        name: 'Custom Tool',
        command: '/opt/my tools/agent',
        args: ['hello world', "it's", '"dbl"', 'a\\b', '$HOME', '`id`', 'l1\nl2', ''],
        env: { TOOL_HOME: '/tmp/tool home', TOOL_QUOTE: "a'b", TOOL_EMPTY: '' }
      },
      {
        id: 'custom-claude',
        name: 'Custom Claude',
        command: '/opt/homebrew/bin/claude',
        args: ['--model', 'sonnet', '--verbose'],
        env: { ANTHROPIC_LOG: 'debug mode' }
      }
    ]
    const allPresets: Preset[] = [
      ...SEED_PRESETS,
      orchestratorPreset('/home/tester/.vibechemy/orchestrator/mcp.json'),
      fableOrchestratorPreset('/home/tester/.vibechemy/orchestrator/mcp.json'),
      codexOrchestratorPreset('/fixture/mcp-token', 'http://127.0.0.1:4880/mcp', {
        model: 'gpt-5.6-sol',
        effort: 'ultra'
      }),
      ...opencodeOrchestratorPresets('/fixture/mcp-token', '/home/tester/.vibechemy/orchestrator/opencode.json'),
      grokOrchestratorPreset('/home/tester/.vibechemy/orchestrator/grok-home'),
      personalAgentPreset({
        command: 'local-agent',
        args: ['chat', '--profile', 'lead'],
        label: 'Local agent',
        color: '#22d3ee'
      }),
      ...presetsFromModels(DEFAULT_OPENCODE_MODELS),
      ...customPresets
    ]
    const h = makeHarness(allPresets)
    const cwd = "/home/tester/Operator's 日本語 café"

    for (const preset of allPresets) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null)
      // Every retained spawn first runs tmux's internal sleep bootstrap — confirm parser refuses it.
      const bootstrap = capturedTmuxCommands()[0]
      expect(bootstrap).toContain('exec /bin/sleep 2147483647')
      const bootstrapParsed = parsePosixCommand(bootstrap)
      expect(bootstrapParsed.ok).toBe(false)
      if (!bootstrapParsed.ok) expect(bootstrapParsed.reason).toMatch(/position \d+/)

      const actual = lastRealTmuxCommand()
      assertRealStringRoundTrips(actual, buildLaunchSpec({ preset, cwd, claudeSessionId: rec.claudeSessionId }))
    }
  })

  it('parses and re-renders account-profile spawns, ControlPlane model/effort overrides, and all sandbox levels', async () => {
    const profilePresets = presetsFromProfiles([{ id: 'p1', agentId: 'claude', label: 'Work Claude', role: 'both' }], {
      mcpConfigPath: '/home/tester/.vibechemy/orchestrator/mcp.json',
      baseDir: PROFILE_BASE
    })
    const codexPreset: Preset = {
      ...SEED_PRESETS.find((p) => p.id === 'codex')!,
      args: codexModelArgs('gpt-5.6-sol', 'medium')
    }
    const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
    const cursor = SEED_PRESETS.find((p) => p.id === 'cursor')!
    const grok = SEED_PRESETS.find((p) => p.id === 'grok')!
    const opencodeGlm = SEED_PRESETS.find((p) => p.id === 'opencode-glm')!
    const kimi = SEED_PRESETS.find((p) => p.id === 'kimi')!

    const h = makeHarness([claudeOpus, codexPreset, cursor, grok, opencodeGlm, kimi, ...profilePresets])
    const realDir = mkdtempSync(join(tmpdir(), "mc-parse space ' 日本語 café "))
    tempDirs.push(realDir)

    // Profile worker, profile lead, sign-in bare, default-login strip
    for (const preset of profilePresets) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, realDir, null)
      assertRealStringRoundTrips(
        lastRealTmuxCommand(),
        buildLaunchSpec({ preset, cwd: realDir, profileBaseDir: PROFILE_BASE, claudeSessionId: rec.claudeSessionId })
      )
    }

    execMock.mockClear()
    const signIn = await h.manager.spawn('claude-opus', realDir, null, {
      argsOverride: [],
      claudeProfileId: 'p1',
      openingPrompt: ''
    })
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({
        preset: claudeOpus,
        cwd: realDir,
        argsOverride: [],
        claudeProfileId: 'p1',
        profileBaseDir: PROFILE_BASE,
        claudeSessionId: signIn.claudeSessionId
      })
    )

    execMock.mockClear()
    const defaultStrip = await h.manager.spawn('profile-p1', realDir, null, { claudeProfileId: null })
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({
        preset: profilePresets.find((p) => p.id === 'profile-p1')!,
        cwd: realDir,
        claudeProfileId: null,
        claudeSessionId: defaultStrip.claudeSessionId
      })
    )

    // ControlPlane model & model + effort overrides
    const overrides: Array<{ presetId: string; model?: string; effort?: string; sandbox?: SandboxLevel }> = [
      { presetId: 'claude-opus', model: 'sonnet' },
      { presetId: 'codex', model: 'gpt-5.6-terra', effort: 'xhigh' },
      { presetId: 'codex', effort: 'ultra' },
      { presetId: 'opencode-glm', model: 'openai/gpt-5' },
      { presetId: 'grok', model: 'grok-4', sandbox: 'read-only' }
    ]
    for (const tc of overrides) {
      execMock.mockClear()
      const info = await h.control.spawnWorker(
        { presetId: tc.presetId, cwd: realDir, model: tc.model, effort: tc.effort, sandbox: tc.sandbox }
      )
      const row = h.manager.rowById(info.workerId)!
      assertRealStringRoundTrips(
        lastRealTmuxCommand(),
        buildLaunchSpec({
          preset: h.presets.get(tc.presetId)!,
          cwd: realDir,
          model: tc.model,
          effort: tc.effort,
          sandbox: tc.sandbox,
          claudeSessionId: row.claudeSessionId
        })
      )
    }

    // Every sandbox level across CLIs + isolated cursor --trust + relative cwd
    const levels: SandboxLevel[] = ['read-only', 'workspace-write', 'full']
    for (const preset of [claudeOpus, codexPreset, cursor, grok, opencodeGlm, kimi]) {
      for (const sandbox of levels) {
        execMock.mockClear()
        const rec = await h.manager.spawn(preset.id, 'relative/work', null, { sandbox })
        assertRealStringRoundTrips(
          lastRealTmuxCommand(),
          buildLaunchSpec({ preset, cwd: 'relative/work', sandbox, claudeSessionId: rec.claudeSessionId })
        )
      }
    }

    execMock.mockClear()
    await h.manager.spawn('cursor', realDir, null, {
      inheritIsolation: { branch: 'vc/cursor-12345678', originRoot: realDir },
      sandbox: 'workspace-write'
    })
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({ preset: cursor, cwd: realDir, isolated: true, sandbox: 'workspace-write' })
    )
  })

  it('parses and re-renders revive, reopen, and legacy-override strings', async () => {
    const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
    const codexLead = codexOrchestratorPreset('/fixture/mcp-token', 'http://127.0.0.1:4880/mcp', {
      model: 'gpt-5.6-sol',
      effort: 'xhigh'
    })
    const h = makeHarness([claudeOpus, codexLead])
    const cwd = tmpdir()

    // Revive Claude pane
    const orig = await h.manager.spawn('claude-opus', cwd, null, {
      argsOverride: ['--model', 'sonnet'],
      sandbox: 'read-only'
    })
    await h.manager.kill(orig.id)
    execMock.mockClear()
    expect((await h.manager.revive(orig.id)).ok).toBe(true)
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({
        preset: claudeOpus,
        cwd,
        claudeOverrides: saveClaudeOverrides(claudeOpus, ['--model', 'sonnet'], 'read-only'),
        argsOverride: claudeConversationArgs(
          ['--model', 'sonnet', '--permission-mode', 'manual', '--disallowedTools', 'Write,Edit'],
          null,
          true
        ),
        sandbox: 'read-only'
      })
    )

    // Reopen Codex orchestrator
    const codexRow = await h.manager.spawn('orchestrator-codex', cwd, null)
    await h.manager.kill(codexRow.id)
    execMock.mockClear()
    expect((await h.manager.reopen(codexRow.id)).ok).toBe(true)
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({
        preset: codexLead,
        cwd,
        argsOverride: ['resume', ...codexLead.args.slice(0, -1)]
      })
    )

    // Legacy overrides spawn path
    execMock.mockClear()
    const legacyOverrides = saveLegacyClaudeOverrides(['--model', 'sonnet', '--permission-mode', 'plan'])
    await h.manager.spawn('claude-opus', cwd, null, {
      claudeOverrides: legacyOverrides,
      argsOverride: ['--model', 'sonnet', '--permission-mode', 'plan', '--resume']
    })
    assertRealStringRoundTrips(
      lastRealTmuxCommand(),
      buildLaunchSpec({
        preset: claudeOpus,
        cwd,
        claudeOverrides: legacyOverrides,
        argsOverride: ['--model', 'sonnet', '--permission-mode', 'plan', '--resume']
      })
    )
  })

  it.skipIf(process.platform === 'win32')(
    'parses and re-renders account-switch strings (recovered, notice, rollback), macOS and Linux only: the Claude account switch is not built for Windows yet',
    async () => {
      const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
      const leadPreset = orchestratorPreset('/home/tester/.vibechemy/orchestrator/mcp.json')
      const codexLead = codexOrchestratorPreset('/fixture/mcp-token', 'http://127.0.0.1:4880/mcp', {
        model: 'gpt-5.6-sol',
        effort: 'xhigh'
      })
      const profiles = presetsFromProfiles(
        [
          { id: 'p1', agentId: 'claude', label: 'Account 1', role: 'both' },
          { id: 'p2', agentId: 'claude', label: 'Account 2', role: 'both' }
        ],
        {
          mcpConfigPath: '/home/tester/.vibechemy/orchestrator/mcp.json',
          baseDir: PROFILE_BASE
        }
      )
      const h = makeHarness([claudeOpus, leadPreset, codexLead, ...profiles])
      const cwd = tmpdir()

      // Switch account recovering legacy start command
      const leadP1 = profiles.find((p) => p.id === 'profile-p1-orch')!
      const leadRow = await h.manager.spawn('profile-p1-orch', cwd, null)
      h.db.setClaudeLaunchArgs(leadRow.id, null)
      const legacyStartCmd = JSON.stringify(
        `cd -- ${cwd} && env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR env CLAUDE_SECURESTORAGE_CONFIG_DIR=${PROFILE_BASE}/profiles/p1 claude --model sonnet --permission-mode plan --session-id ${SID}`
      )
      h.paneStartCommand.mockResolvedValue(legacyStartCmd)
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: SID, state: 'idle', pid: 4242 })
      h.hasClaudeTranscript.mockResolvedValue(true)

      execMock.mockClear()
      expect((await h.manager.switchAccount(leadRow.id, 'p2')).ok).toBe(true)
      assertRealStringRoundTrips(
        lastRealTmuxCommand(),
        buildLaunchSpec({
          preset: leadP1,
          cwd,
          claudeProfileId: 'p2',
          profileBaseDir: PROFILE_BASE,
          claudeSwitch: {
            rolePreset: leadP1,
            recoveredStartCommand: legacyStartCmd,
            conversationId: SID,
            hasTranscript: true
          }
        })
      )

      // Switch account with notice line + legacy rollback
      const workerP1 = profiles.find((p) => p.id === 'profile-p1')!
      const legacyWorkerRow = await h.manager.spawn('profile-p1', cwd, null)
      h.db.setAccountProfileId(legacyWorkerRow.id, null)
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: null, state: 'idle', pid: 4242 })
      h.isPaneLive.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      execMock.mockClear()
      const swRollback = await h.manager.switchAccount(legacyWorkerRow.id, 'p2')
      expect(swRollback).toMatchObject({ ok: false, rolledBack: true })
      const [targetActual, rollbackActual] = capturedTmuxCommands()

      expect(targetActual).toContain(CLAUDE_PICKER_NOTICE)
      assertRealStringRoundTrips(
        targetActual,
        buildLaunchSpec({
          preset: workerP1,
          cwd,
          claudeProfileId: 'p2',
          profileBaseDir: PROFILE_BASE,
          claudeSwitch: {
            rolePreset: workerP1,
            overrides: saveClaudeOverrides(workerP1, undefined),
            conversationId: null,
            hasTranscript: false
          }
        })
      )
      assertRealStringRoundTrips(
        rollbackActual,
        buildLaunchSpec({
          preset: workerP1,
          cwd,
          claudeSwitch: {
            rolePreset: workerP1,
            overrides: saveClaudeOverrides(workerP1, undefined),
            conversationId: null,
            hasTranscript: false,
            rollback: true,
            accountEnv: {
              CLAUDE_SECURESTORAGE_CONFIG_DIR: profileLaunchEnv(PROFILE_BASE, 'p1').CLAUDE_SECURESTORAGE_CONFIG_DIR
            }
          }
        })
      )
    }
  )
})
