/**
 * Byte-for-byte equivalence tests pinning `renderPosixCommand(buildLaunchSpec(input))`
 * against the exact strings Vibechemy builds today.
 *
 * Every expected value is produced by executing the real existing code paths:
 * - `PresetRegistry.buildLaunchCommand` + `shellQuote` (`src/main/presets/PresetRegistry.ts`)
 * - `SEED_PRESETS` (`src/main/presets/seeds.ts`), `presetsFromProfiles`, `profileLaunchEnv`,
 *   `presetsFromCustomAgents`, `presetsFromModels`, `personalAgentPreset`, `orchestrator/setup`
 * - `SessionManager.spawn`, `switchAccount` (target, picker notice, recovered legacy args,
 *   rollback), `revive`, and `reopen` (`src/main/sessions/SessionManager.ts`)
 * - `ControlPlane.spawnWorker` (`src/main/control/ControlPlane.ts`)
 * - `tmux.newDetachedSession` and `tmux.respawnPane` (`src/main/sessions/tmux.ts`) with
 *   `node:child_process.execFile` mocked so no real tmux process is ever started.
 *
 * Note on DB harness: `better-sqlite3` is a native module that may carry the Electron ABI
 * instead of the Node ABI. `SessionManager` uses `DB` purely through `db.prepare(sql)` and
 * imports `DB` type-only, so a minimal in-memory `FakeDb` exercises the real `SessionManager`
 * methods without touching native SQLite or modifying any existing file.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Preset, SessionRecord } from '@shared/types'
import type { SandboxLevel } from '@shared/agents/sandbox'
import { presetsFromCustomAgents } from '@shared/agents/custom'
import { presetsFromModels, DEFAULT_OPENCODE_MODELS } from '@shared/agents/opencode'
import { personalAgentPreset } from '@shared/agents/personalAgent'
import { codexModelArgs } from '@shared/agents/models'
import { CLAUDE_PICKER_NOTICE, claudeConversationArgs } from '@shared/sessions/claudeSwitch'
import { saveClaudeOverrides, saveLegacyClaudeOverrides } from '@shared/sessions/claudeLaunch'
import { PresetRegistry, shellQuote } from '../PresetRegistry'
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
import {
  buildLaunchSpec,
  posixShellQuote,
  renderPosixCommand,
  renderPosixProgram,
  toHostLaunch,
  type MainBuildLaunchSpecInput
} from './index'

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

/** Minimal pure-JS in-memory stub implementing only the SQL statements `SessionManager` executes. */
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
        if (sql.includes(' FROM sessions')) {
          return [...this.rows.values()].map((r) => ({ ...r }))
        }
        throw new Error(`Unexpected SQL in FakeDb.all: ${sql}`)
      }
    }
  }
}

/** Return every real `new-session` or `respawn-pane` command string captured by mocked `execFile`. */
function capturedTmuxCommands(): string[] {
  return execMock.mock.calls
    .map((call) => call[1] as string[])
    .filter((args) => args.includes('new-session') || args.includes('respawn-pane'))
    .map((args) => args.at(-1)!)
}

/** Return the actual launched command string (ignoring tmux's internal sleep bootstrap). */
function lastRealTmuxCommand(): string {
  const real = capturedTmuxCommands().filter((cmd) => !cmd.endsWith(' && exec /bin/sleep 2147483647'))
  if (real.length === 0) throw new Error('No tmux launch command captured')
  return real[real.length - 1]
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

  // Forward `newDetachedSession` and `respawnPane` to the REAL `tmux.ts` functions (which go
  // through `tmux.ts`'s private `launchCommand(cwd, command)` into mocked `execFile`).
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

/** Deterministic PRNG (Mulberry32) for reproducible randomized tests. */
function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const FUZZ_CHARS = [
  'a',
  'Z',
  '0',
  ' ',
  "'",
  '"',
  '\\',
  '$',
  '`',
  '\n',
  '\r',
  '\t',
  ';',
  '&',
  '|',
  '<',
  '>',
  '(',
  ')',
  '=',
  '-',
  '/',
  '.',
  ':',
  '@',
  '%',
  '+',
  ',',
  '~',
  '*',
  '?',
  '#',
  '!',
  '日',
  'é',
  '’'
]

function fuzzString(rng: () => number, maxLen: number): string {
  const len = Math.floor(rng() * (maxLen + 1))
  let out = ''
  for (let i = 0; i < len; i++) out += FUZZ_CHARS[Math.floor(rng() * FUZZ_CHARS.length)]
  return out
}

const tempDirs: string[] = []
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  execMock.mockReset().mockResolvedValue({ stdout: '', stderr: '' })
})

describe('LaunchSpec byte-for-byte equivalence with existing launch builders', () => {
  it('matches every seed preset byte for byte', async () => {
    const h = makeHarness(SEED_PRESETS)
    const cwd = '/home/tester/project'
    for (const preset of SEED_PRESETS) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null)
      const actual = lastRealTmuxCommand()
      const spec = buildLaunchSpec({
        preset,
        cwd,
        claudeSessionId: rec.claudeSessionId
      })
      expect(renderPosixCommand(spec)).toBe(actual)
      expect(toHostLaunch(spec).unsupported).toEqual([])
    }
  })

  it('matches all orchestrator, personal-agent and OpenCode-roster presets', async () => {
    const orchPresets: Preset[] = [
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
      ...presetsFromModels(DEFAULT_OPENCODE_MODELS)
    ]
    const h = makeHarness(orchPresets)
    const cwd = '/home/tester/workspace'
    for (const preset of orchPresets) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null)
      const actual = lastRealTmuxCommand()
      const spec = buildLaunchSpec({
        preset,
        cwd,
        claudeSessionId: rec.claudeSessionId
      })
      expect(renderPosixCommand(spec)).toBe(actual)
      expect(toHostLaunch(spec).unsupported).toEqual([])
    }
  })

  it('matches custom presets with arguments and environment (both non-Claude and Claude)', async () => {
    const customFromSettings = presetsFromCustomAgents([
      { id: 'custom-aider', label: 'Aider', command: 'aider --model sonnet --no-auto-commits' }
    ])[0]
    const customWithEnv: Preset = {
      id: 'custom-tool',
      name: 'Custom Tool',
      command: '/opt/my tools/agent',
      args: ['--mode', 'fast mode', '--tag=v1'],
      env: {
        TOOL_HOME: '/tmp/tool home',
        TOOL_QUOTE: "a'b",
        TOOL_PLAIN: '/var/lib/tool',
        TOOL_EMPTY: ''
      }
    }
    const customClaude: Preset = {
      id: 'custom-claude',
      name: 'Custom Claude',
      command: '/opt/homebrew/bin/claude',
      args: ['--model', 'sonnet', '--verbose'],
      env: { ANTHROPIC_LOG: 'debug mode' }
    }
    const presets = [customFromSettings, customWithEnv, customClaude]
    const h = makeHarness(presets)
    const cwd = '/repo'

    for (const preset of presets) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null, {
        envOverride: { EXTRA_ENV: 'overridden value' }
      })
      const actual = lastRealTmuxCommand()
      const spec = buildLaunchSpec({
        preset,
        cwd,
        envOverride: { EXTRA_ENV: 'overridden value' },
        claudeSessionId: rec.claudeSessionId
      })
      expect(renderPosixCommand(spec)).toBe(actual)
      // Verify the double `env -u ... env ...` shape for custom Claude with env.
      if (preset.id === 'custom-claude') {
        expect(actual).toContain(
          "env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR env ANTHROPIC_LOG='debug mode' EXTRA_ENV='overridden value' /opt/homebrew/bin/claude"
        )
      }
    }
  })

  it.skipIf(process.platform === 'win32')(
    'matches account-profile presets (worker, lead, sign-in override, and default-login strip), macOS and Linux only: Claude account profiles are not built for Windows yet',
    async () => {
      const profilePresets = presetsFromProfiles(
        [{ id: 'p1', agentId: 'claude', label: 'Work Claude', role: 'both' }],
        {
          mcpConfigPath: '/home/tester/.vibechemy/orchestrator/mcp.json',
          baseDir: PROFILE_BASE,
          leadModel: 'claude-fable-5',
          workerModel: 'opus'
        }
      )
      const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
      const h = makeHarness([claudeOpus, ...profilePresets])
      const cwd = '/home/tester/repo'

      // 1. Profile worker and profile orchestrator
      for (const preset of profilePresets) {
        execMock.mockClear()
        const rec = await h.manager.spawn(preset.id, cwd, null)
        const actual = lastRealTmuxCommand()
        const spec = buildLaunchSpec({
          preset,
          cwd,
          profileBaseDir: PROFILE_BASE,
          claudeSessionId: rec.claudeSessionId
        })
        expect(renderPosixCommand(spec)).toBe(actual)
        expect(actual).toContain(
          `env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR env CLAUDE_SECURESTORAGE_CONFIG_DIR=${PROFILE_BASE}/profiles/p1 CLAUDE_CONFIG_DIR=${PROFILE_BASE}/profiles/p1/config claude`
        )
      }

      // 2. Profile sign-in pane (IPC.profileSignIn: claude-opus + argsOverride: [] + claudeProfileId: 'p1')
      execMock.mockClear()
      const signInRec = await h.manager.spawn('claude-opus', cwd, null, {
        argsOverride: [],
        claudeProfileId: 'p1',
        openingPrompt: ''
      })
      const signInActual = lastRealTmuxCommand()
      const signInSpec = buildLaunchSpec({
        preset: claudeOpus,
        cwd,
        argsOverride: [],
        claudeProfileId: 'p1',
        profileBaseDir: PROFILE_BASE,
        claudeSessionId: signInRec.claudeSessionId
      })
      expect(renderPosixCommand(signInSpec)).toBe(signInActual)

      // 3. Explicit claudeProfileId: null on a profile preset strips account env (Default login)
      const workerProfile = profilePresets.find((p) => p.id === 'profile-p1')!
      execMock.mockClear()
      const defaultRec = await h.manager.spawn('profile-p1', cwd, null, { claudeProfileId: null })
      const defaultActual = lastRealTmuxCommand()
      const defaultSpec = buildLaunchSpec({
        preset: workerProfile,
        cwd,
        claudeProfileId: null,
        claudeSessionId: defaultRec.claudeSessionId
      })
      expect(renderPosixCommand(defaultSpec)).toBe(defaultActual)
      expect(defaultActual).not.toContain('CLAUDE_CONFIG_DIR=')
      expect(defaultActual).toContain('env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR claude')
    }
  )

  it('matches model override and model + effort override via real ControlPlane.spawnWorker', async () => {
    const codexWithDefault: Preset = {
      ...SEED_PRESETS.find((p) => p.id === 'codex')!,
      args: codexModelArgs('gpt-5.6-sol', 'medium')
    }
    const list: Preset[] = [
      SEED_PRESETS.find((p) => p.id === 'claude-opus')!,
      codexWithDefault,
      SEED_PRESETS.find((p) => p.id === 'opencode-glm')!,
      SEED_PRESETS.find((p) => p.id === 'grok')!
    ]
    const h = makeHarness(list)
    const existingDir = tmpdir()

    const cases: Array<{ presetId: string; model?: string; effort?: string; sandbox?: SandboxLevel }> = [
      { presetId: 'claude-opus', model: 'sonnet' },
      { presetId: 'claude-opus', model: 'haiku', effort: 'high' },
      { presetId: 'codex', model: 'gpt-5.6-terra' },
      { presetId: 'codex', model: 'gpt-5.6-terra', effort: 'xhigh' },
      { presetId: 'codex', effort: 'ultra' },
      { presetId: 'opencode-glm', model: 'openai/gpt-5' },
      { presetId: 'grok', model: 'grok-4', sandbox: 'read-only' }
    ]

    for (const tc of cases) {
      execMock.mockClear()
      const info = await h.control.spawnWorker(
        { presetId: tc.presetId, cwd: existingDir, model: tc.model, effort: tc.effort, sandbox: tc.sandbox }
      )
      const row = h.manager.rowById(info.workerId)!
      const actual = lastRealTmuxCommand()
      const preset = h.presets.get(tc.presetId)!
      const spec = buildLaunchSpec({
        preset,
        cwd: existingDir,
        model: tc.model,
        effort: tc.effort,
        sandbox: tc.sandbox,
        claudeSessionId: row.claudeSessionId
      })
      expect(renderPosixCommand(spec)).toBe(actual)
    }
    // Validation parity: unsupported model override and custom Claude conversation flags both throw.
    const cursorPreset = SEED_PRESETS.find((p) => p.id === 'cursor')!
    const customBadClaude: Preset = {
      id: 'custom-bad-claude',
      name: 'Bad Claude',
      command: 'claude',
      args: ['--continue'],
      env: {}
    }
    const hErr = makeHarness([cursorPreset, customBadClaude])
    await expect(
      hErr.control.spawnWorker({ presetId: 'cursor', cwd: existingDir, model: 'foo' })
    ).rejects.toThrow(/does not support a model override/)
    expect(() => buildLaunchSpec({ preset: cursorPreset, cwd: existingDir, model: 'foo' })).toThrow(
      /does not support a model override/
    )
    await expect(hErr.manager.spawn('custom-bad-claude', existingDir, null)).rejects.toThrow(
      /Custom Claude chip conversation arguments are not supported/
    )
    expect(() => buildLaunchSpec({ preset: customBadClaude, cwd: existingDir, claudeSessionId: SID })).toThrow(
      /Custom Claude chip conversation arguments are not supported/
    )
  })

  it('matches every sandbox level across every CLI, plus isolated cursor --trust and legacy overrides', async () => {
    const customFullCodex: Preset = {
      id: 'custom-codex-full',
      name: 'Codex Full',
      command: 'codex',
      args: ['-s', 'danger-full-access'],
      env: {}
    }
    const customUnknown: Preset = {
      id: 'custom-unknown',
      name: 'Unknown',
      command: '/opt/custom-agent',
      args: ['--flag'],
      env: {}
    }
    const presets: Preset[] = [
      SEED_PRESETS.find((p) => p.id === 'claude-opus')!,
      SEED_PRESETS.find((p) => p.id === 'codex')!,
      customFullCodex,
      SEED_PRESETS.find((p) => p.id === 'cursor')!,
      SEED_PRESETS.find((p) => p.id === 'grok')!,
      SEED_PRESETS.find((p) => p.id === 'opencode-glm')!,
      SEED_PRESETS.find((p) => p.id === 'kimi')!,
      customUnknown
    ]
    const h = makeHarness(presets)
    const cwd = '/repo'
    const levels: Array<SandboxLevel | undefined> = [undefined, 'read-only', 'workspace-write', 'full']

    for (const preset of presets) {
      for (const sandbox of levels) {
        execMock.mockClear()
        const rec = await h.manager.spawn(preset.id, cwd, null, sandbox ? { sandbox } : {})
        const actual = lastRealTmuxCommand()
        const spec = buildLaunchSpec({
          preset,
          cwd,
          sandbox,
          claudeSessionId: rec.claudeSessionId
        })
        expect(renderPosixCommand(spec)).toBe(actual)
      }
    }

    // Also verify preset.sandbox default and presetRequestsFullAccess auto-default.
    const presetPinnedSandbox: Preset = {
      id: 'custom-pinned',
      name: 'Pinned Read-Only',
      command: 'claude',
      args: ['--model', 'sonnet'],
      env: {},
      sandbox: 'read-only'
    }
    const presetAutoFull: Preset[] = [
      { id: 'auto-claude', name: 'Auto Claude', command: 'claude', args: ['--dangerously-skip-permissions'], env: {} },
      {
        id: 'auto-codex',
        name: 'Auto Codex',
        command: 'codex',
        args: ['--dangerously-bypass-approvals-and-sandbox'],
        env: {}
      },
      { id: 'auto-cursor', name: 'Auto Cursor', command: 'cursor-agent', args: ['--yolo'], env: {} },
      { id: 'auto-grok', name: 'Auto Grok', command: 'grok', args: ['--always-approve'], env: {} },
      { id: 'auto-opencode', name: 'Auto OC', command: 'opencode', args: ['--auto'], env: {} },
      { id: 'auto-kimi', name: 'Auto Kimi', command: 'kimi', args: ['--yolo'], env: {} }
    ]
    const hAuto = makeHarness([presetPinnedSandbox, ...presetAutoFull])
    for (const preset of [presetPinnedSandbox, ...presetAutoFull]) {
      execMock.mockClear()
      const rec = await hAuto.manager.spawn(preset.id, cwd, null)
      const actual = lastRealTmuxCommand()
      expect(renderPosixCommand(buildLaunchSpec({ preset, cwd, claudeSessionId: rec.claudeSessionId }))).toBe(actual)
    }

    // Isolated cursor-agent worktree automatically prepends `--trust`.
    const cursorPreset = SEED_PRESETS.find((p) => p.id === 'cursor')!
    execMock.mockClear()
    await h.manager.spawn('cursor', cwd, null, {
      inheritIsolation: { branch: 'vc/cursor-12345678', originRoot: '/repo' },
      sandbox: 'workspace-write'
    })
    const cursorActual = lastRealTmuxCommand()
    const cursorSpec = buildLaunchSpec({
      preset: cursorPreset,
      cwd,
      isolated: true,
      sandbox: 'workspace-write'
    })
    expect(renderPosixCommand(cursorSpec)).toBe(cursorActual)
    expect(cursorSpec.args).toEqual(['--trust', '--sandbox', 'enabled'])

    // Legacy Claude overrides preserve original permission flags without re-applying sandbox.
    const claudePreset = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
    const legacyOverrides = saveLegacyClaudeOverrides(['--model', 'sonnet', '--permission-mode', 'plan'])
    execMock.mockClear()
    const legacyRec = await h.manager.spawn('claude-opus', cwd, null, {
      claudeOverrides: legacyOverrides,
      argsOverride: ['--model', 'sonnet', '--permission-mode', 'plan', '--resume']
    })
    const legacyActual = lastRealTmuxCommand()
    const legacySpec = buildLaunchSpec({
      preset: claudePreset,
      cwd,
      claudeOverrides: legacyOverrides,
      argsOverride: ['--model', 'sonnet', '--permission-mode', 'plan', '--resume'],
      claudeSessionId: legacyRec.claudeSessionId
    })
    expect(renderPosixCommand(legacySpec)).toBe(legacyActual)
  })

  it('matches Claude session id, explicit resume, failover argsPrepend, revive, and Codex reopen', async () => {
    const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
    const codexLead = codexOrchestratorPreset('/fixture/mcp-token', 'http://127.0.0.1:4880/mcp', {
      model: 'gpt-5.6-sol',
      effort: 'xhigh'
    })
    const h = makeHarness([claudeOpus, codexLead])
    const cwd = tmpdir()

    // 1. Explicit --resume <uuid>
    execMock.mockClear()
    await h.manager.spawn('claude-opus', cwd, null, { argsOverride: ['--model', 'sonnet', '--resume', SID] })
    expect(
      renderPosixCommand(
        buildLaunchSpec({
          preset: claudeOpus,
          cwd,
          argsOverride: ['--model', 'sonnet', '--resume', SID]
        })
      )
    ).toBe(lastRealTmuxCommand())

    // 2. Failover argsPrepend: ['--resume']
    execMock.mockClear()
    await h.manager.spawn('claude-opus', cwd, null, { argsPrepend: ['--resume'] })
    expect(
      renderPosixCommand(
        buildLaunchSpec({
          preset: claudeOpus,
          cwd,
          argsPrepend: ['--resume']
        })
      )
    ).toBe(lastRealTmuxCommand())

    // 3. Claude revive (picker --resume with saved overrides)
    const original = await h.manager.spawn('claude-opus', cwd, null, {
      argsOverride: ['--model', 'sonnet'],
      sandbox: 'read-only'
    })
    await h.manager.kill(original.id)
    execMock.mockClear()
    const revived = await h.manager.revive(original.id)
    expect(revived.ok).toBe(true)
    const revivedActual = lastRealTmuxCommand()
    const revivedSpec = buildLaunchSpec({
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
    expect(renderPosixCommand(revivedSpec)).toBe(revivedActual)

    // 4. Codex orchestrator reopen (`codex resume <flags without prompt>`)
    const codexRow = await h.manager.spawn('orchestrator-codex', cwd, null)
    await h.manager.kill(codexRow.id)
    execMock.mockClear()
    const reopened = await h.manager.reopen(codexRow.id)
    expect(reopened.ok).toBe(true)
    const reopenedActual = lastRealTmuxCommand()
    const reopenedSpec = buildLaunchSpec({
      preset: codexLead,
      cwd,
      argsOverride: ['resume', ...codexLead.args.slice(0, -1)]
    })
    expect(renderPosixCommand(reopenedSpec)).toBe(reopenedActual)
  })

  it.skipIf(process.platform === 'win32')(
    'matches account switch with recovered arguments, notice line in front, and rollback, macOS and Linux only: the Claude account switch is not built for Windows yet',
    async () => {
      const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
      const leadPreset = orchestratorPreset('/home/tester/.vibechemy/orchestrator/mcp.json')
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
      const h = makeHarness([claudeOpus, leadPreset, ...profiles])
      const cwd = "/tmp/Operator's 日本語 café"

      // 1. Account switch on a pre-migration orchestrator pane recovering args from `paneStartCommand`
      const leadP1 = profiles.find((p) => p.id === 'profile-p1-orch')!
      const row = await h.manager.spawn('profile-p1-orch', cwd, null)
      // Simulate a pre-migration pane with no saved `claude_launch_args`.
      h.db.setClaudeLaunchArgs(row.id, null)
      const legacyStartCmd = JSON.stringify(
        `cd -- '/tmp/Operator'\\''s 日本語 café' && env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR env CLAUDE_SECURESTORAGE_CONFIG_DIR=${PROFILE_BASE}/profiles/p1 claude --model sonnet --permission-mode plan --mcp-config '/old/mcp config.json' --append-system-prompt 'Old briefing' --session-id ${SID}`
      )
      h.paneStartCommand.mockResolvedValue(legacyStartCmd)
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: SID, state: 'idle', pid: 4242 })
      h.hasClaudeTranscript.mockResolvedValue(true)

      execMock.mockClear()
      const sw1 = await h.manager.switchAccount(row.id, 'p2')
      expect(sw1).toMatchObject({ ok: true, conversationId: SID, picker: false })
      const sw1Actual = lastRealTmuxCommand()
      const sw1Spec = buildLaunchSpec({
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
      expect(renderPosixCommand(sw1Spec)).toBe(sw1Actual)
      expect(toHostLaunch(sw1Spec).unsupported).toEqual([])

      // 1b. Account switch when target has NO transcript yet → `--session-id <sid>` instead of `--resume <sid>`
      const noTranscriptRow = await h.manager.spawn('profile-p1', cwd, null)
      const workerP1Preset = profiles.find((p) => p.id === 'profile-p1')!
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: SID, state: 'idle', pid: 4242 })
      h.hasClaudeTranscript.mockResolvedValue(false)
      execMock.mockClear()
      const swNoTranscript = await h.manager.switchAccount(noTranscriptRow.id, 'p2')
      expect(swNoTranscript).toMatchObject({ ok: true, conversationId: SID, picker: false })
      expect(
        renderPosixCommand(
          buildLaunchSpec({
            preset: workerP1Preset,
            cwd,
            claudeProfileId: 'p2',
            profileBaseDir: PROFILE_BASE,
            claudeSwitch: {
              rolePreset: workerP1Preset,
              overrides: saveClaudeOverrides(workerP1Preset, undefined),
              conversationId: SID,
              hasTranscript: false
            }
          })
        )
      ).toBe(lastRealTmuxCommand())
      h.hasClaudeTranscript.mockResolvedValue(true)

      // 2. Account switch with unverified conversation (null) → notice line in front + `--resume` picker
      const workerRow = await h.manager.spawn('profile-p1', cwd, null)
      const workerP1 = profiles.find((p) => p.id === 'profile-p1')!
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: null, state: 'idle', pid: 4242 })
      execMock.mockClear()
      const sw2 = await h.manager.switchAccount(workerRow.id, null)
      expect(sw2).toMatchObject({ ok: true, conversationId: null, picker: true, message: CLAUDE_PICKER_NOTICE })
      const sw2Actual = lastRealTmuxCommand()
      const sw2Spec = buildLaunchSpec({
        preset: workerP1,
        cwd,
        claudeProfileId: null,
        claudeSwitch: {
          rolePreset: workerP1,
          overrides: saveClaudeOverrides(workerP1, undefined),
          conversationId: null,
          hasTranscript: false
        }
      })
      expect(renderPosixCommand(sw2Spec)).toBe(sw2Actual)
      expect(sw2Actual).toContain(`printf '%s\\n' '${CLAUDE_PICKER_NOTICE}'; env -u CLAUDE_CONFIG_DIR`)
      expect(toHostLaunch(sw2Spec).unsupported).toEqual([expect.objectContaining({ field: 'notice' })])

      // 3. Rollback when target launch dies on startup (also testing legacy profile rollback env!)
      const legacyRow = await h.manager.spawn('profile-p1', cwd, null)
      // Simulate a legacy profile row (`accountProfileId: null`, `presetId: 'profile-p1'`) where
      // sourceEnv contains ONLY `CLAUDE_SECURESTORAGE_CONFIG_DIR` (`SessionManager.ts:527`).
      h.db.setAccountProfileId(legacyRow.id, null)
      h.discoverClaudeConversation.mockResolvedValue({ sessionId: null, state: 'idle', pid: 4242 })
      // First isPaneLive check (pre-switch) → true; target verifyStartup → false; rollback verifyStartup → true.
      h.isPaneLive.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      execMock.mockClear()
      const sw3 = await h.manager.switchAccount(legacyRow.id, 'p2')
      expect(sw3).toMatchObject({ ok: false, rolledBack: true })
      const respawns = capturedTmuxCommands()
      expect(respawns).toHaveLength(2)
      const [targetActual, rollbackActual] = respawns

      const targetSpec = buildLaunchSpec({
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
      const rollbackSpec = buildLaunchSpec({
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
      expect(renderPosixCommand(targetSpec)).toBe(targetActual)
      expect(renderPosixCommand(rollbackSpec)).toBe(rollbackActual)
      // Target carries the notice; rollback never does.
      expect(targetActual).toContain(`printf '%s\\n' '${CLAUDE_PICKER_NOTICE}';`)
      expect(rollbackActual).not.toContain('printf')
      expect(rollbackActual).toContain(`CLAUDE_SECURESTORAGE_CONFIG_DIR=${PROFILE_BASE}/profiles/p1`)
      expect(rollbackActual).not.toContain('CLAUDE_CONFIG_DIR=')
    }
  )

  it('matches working directories with spaces, single quote, non-ASCII, and relative paths', async () => {
    const trickyRealDir = mkdtempSync(join(tmpdir(), "mc-launch space ' 日本語 café "))
    tempDirs.push(trickyRealDir)

    const claudeOpus = SEED_PRESETS.find((p) => p.id === 'claude-opus')!
    const codex = SEED_PRESETS.find((p) => p.id === 'codex')!
    const h = makeHarness([claudeOpus, codex])

    const cwds = [
      '/tmp/plain',
      "/tmp/Operator's 日本語 café",
      "/tmp/two words 'quoted' $HOME `id` ; 日本語",
      'relative/work',
      trickyRealDir
    ]

    for (const cwd of cwds) {
      for (const preset of [claudeOpus, codex]) {
        execMock.mockClear()
        const rec = await h.manager.spawn(preset.id, cwd, null)
        const actual = lastRealTmuxCommand()
        const spec = buildLaunchSpec({
          preset,
          cwd,
          claudeSessionId: rec.claudeSessionId
        })
        expect(spec.cwd).toBe(resolve(cwd))
        expect(renderPosixCommand(spec)).toBe(actual)
      }
    }

    // Also verify through ControlPlane.spawnWorker on the real temp directory.
    execMock.mockClear()
    const info = await h.control.spawnWorker({ presetId: 'codex', cwd: trickyRealDir, model: 'gpt-5.6-terra' })
    expect(info.cwd).toBe(trickyRealDir)
    expect(renderPosixCommand(buildLaunchSpec({ preset: codex, cwd: trickyRealDir, model: 'gpt-5.6-terra' }))).toBe(
      lastRealTmuxCommand()
    )
  })

  it('matches arguments with spaces, single/double quotes, backslashes, $, backticks, newlines, and empty string', async () => {
    const trickyArgs = [
      'hello world',
      "it's a 'single' quote",
      'say "double quotes"',
      'back\\slash\\\\end\\',
      '$HOME $(whoami) ${PATH}',
      '`uname -a`',
      'line1\nline2\nline3',
      '',
      'plain-token_1/2:3=4@5%6+7,8',
      'combined \' " \\ $ ` \n 日本語 café'
    ]
    const trickyEnv: Record<string, string> = {
      E_SPACE: 'hello world',
      E_SINGLE: "don't stop",
      E_DOUBLE: '"quoted"',
      E_BACKSLASH: 'a\\b\\c',
      E_DOLLAR: '$HOME $(id)',
      E_BACKTICK: '`id`',
      E_NEWLINE: 'first\nsecond',
      E_EMPTY: '',
      E_UNICODE: '日本語 café'
    }

    const nonClaude: Preset = {
      id: 'custom-tricky',
      name: 'Tricky',
      command: 'custom-cli',
      args: trickyArgs,
      env: trickyEnv
    }
    const claudePreset: Preset = {
      id: 'custom-claude-tricky',
      name: 'Claude Tricky',
      command: 'claude',
      args: trickyArgs,
      env: trickyEnv
    }

    const h = makeHarness([nonClaude, claudePreset])
    const cwd = "/tmp/Operator's 日本語 café"

    for (const preset of [nonClaude, claudePreset]) {
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null)
      const actual = lastRealTmuxCommand()
      const spec = buildLaunchSpec({
        preset,
        cwd,
        claudeSessionId: rec.claudeSessionId
      })
      expect(renderPosixCommand(spec)).toBe(actual)
      // Also pin PresetRegistry.buildLaunchCommand directly for non-Claude (no unsetEnv).
      if (preset.id === 'custom-tricky') {
        expect(renderPosixProgram(spec)).toBe(h.presets.buildLaunchCommand(preset))
      }
    }
  })

  it('matches 350 randomised argument, environment, cwd, and sandbox combinations byte for byte', async () => {
    const rng = makeRng(0x5eed2026)
    const commands = [
      'claude',
      '/opt/homebrew/bin/claude',
      'codex',
      'opencode',
      'cursor-agent',
      'grok',
      'kimi',
      'agy',
      'zsh',
      '/opt/custom/my agent'
    ]
    const sandboxes: Array<SandboxLevel | undefined> = [undefined, 'read-only', 'workspace-write', 'full']
    const envKeys = ['ALPHA', 'BETA_2', 'MC_TOKEN', 'OPENCODE_THEME', 'CUSTOM_DIR', 'Z_EMPTY', 'X_QUOTE', 'Y_LINE']

    for (let i = 0; i < 350; i++) {
      const command = commands[Math.floor(rng() * commands.length)]
      const argCount = Math.floor(rng() * 10)
      const args: string[] = []
      for (let j = 0; j < argCount; j++) {
        // Every 7th arg is forced to empty string; others are random tricky strings.
        args.push(rng() < 0.14 ? '' : fuzzString(rng, 22))
      }

      const env: Record<string, string> = {}
      const envCount = Math.floor(rng() * 6)
      for (let k = 0; k < envCount; k++) {
        const key = envKeys[Math.floor(rng() * envKeys.length)]
        env[key] = rng() < 0.15 ? '' : fuzzString(rng, 22)
      }

      const cwd = rng() < 0.15 ? `rel/${fuzzString(rng, 10)}` : '/' + fuzzString(rng, 24)
      const sandbox = sandboxes[Math.floor(rng() * sandboxes.length)]
      const isOrchestrator = rng() < 0.2
      const preset: Preset = {
        id: `fuzz-${i}`,
        name: `Fuzz ${i}`,
        command,
        args,
        env,
        isOrchestrator
      }

      // 1. Direct quoting equivalence against exported `PresetRegistry.shellQuote`.
      expect(posixShellQuote(cwd)).toBe(shellQuote(cwd))
      expect(posixShellQuote(command)).toBe(shellQuote(command))
      for (const a of args) expect(posixShellQuote(a)).toBe(shellQuote(a))
      for (const v of Object.values(env)) expect(posixShellQuote(v)).toBe(shellQuote(v))

      // 2. Direct PresetRegistry.buildLaunchCommand equivalence (no unsetEnv / no notice).
      const reg = PresetRegistry.from([preset])
      expect(renderPosixProgram({ file: preset.command, args: preset.args, env: preset.env, unsetEnv: [] })).toBe(
        reg.buildLaunchCommand(preset)
      )

      // 3. Full SessionManager.spawn -> tmux.newDetachedSession equivalence.
      const h = makeHarness([preset])
      execMock.mockClear()
      const rec = await h.manager.spawn(preset.id, cwd, null, sandbox ? { sandbox } : {})
      const actual = lastRealTmuxCommand()
      const spec: MainBuildLaunchSpecInput = {
        preset,
        cwd,
        sandbox,
        claudeSessionId: rec.claudeSessionId
      }
      expect(renderPosixCommand(buildLaunchSpec(spec))).toBe(actual)
    }
  })
})
