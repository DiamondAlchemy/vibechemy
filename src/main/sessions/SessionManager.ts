import {
  saveLegacyClaudeOverrides,
  saveClaudeOverrides,
  restoreClaudeLaunch,
  type ClaudeLaunchOverrides
} from '@shared/sessions/claudeLaunch'
import { claudePaneLabel, switchedPaneTitle } from '@shared/sessions/paneLabel'
import { v4 as uuid } from 'uuid'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { homedir } from 'node:os'
import type { DB } from '../db/database'
import { pickCallsign } from '../../shared/agents/callsigns'
import type { PresetRegistry } from '../presets/PresetRegistry'
import type { SessionRecord, SessionStatus, TaskState, Preset } from '@shared/types'
import { ContextProvider } from '../context/ContextProvider'
import { StandardsStore } from '../standards/StandardsStore'
import { isGitRepo, currentRef, addWorktree, provisionNodeModules } from './worktree'
import { sessionBackend as tmuxDefault, type LiveCensus } from './backend'
import { FileEnvError } from '@shared/sessionhost/protocol'
import { verifyStartup, StartupExitError, type StartupProbe } from './startup'
import { waitForPaneStable, type PaneStableOpts } from './paneReady'
import { hasCliComposer, isClaudeCli } from '@shared/sessions/cliKind'
import { detectTrustPrompt, trustQuestionOnScreen, TRUST_TAIL_LINES } from '@shared/agents/trustPrompt'
import { shouldCaptureAccount } from '@shared/sessions/accountBadge'
import {
  selectClosedOrchestrators,
  closedOrchestratorKey,
  type ReopenDismissMap
} from '@shared/sessions/closedOrchestrators'
import { SettingsStore } from '../settings/SettingsStore'
import { ActivityLog } from '../activity/ActivityLog'
import { PRODUCT_IDENTITY } from '@shared/product'
import { boundLastOutput, LAST_OUTPUT_MAX_LINES } from './blackbox'
import type { PtyExitSnapshot } from './PtyBridge'
import { probeHeadroom, type Headroom } from './headroom'
import { diagnoseFailure } from '@shared/sessions/spawnFailure'
import { claudeProfileFailure } from '@shared/agents/claudeProfileFailure'
import { applySandboxToArgs, presetRequestsFullAccess, type SandboxLevel } from '@shared/agents/sandbox'
import {
  hasClaudeSignedOutFooter,
  validateCustomClaudeArgs,
  claudeConversationArgs,
  switchPresetId,
  withoutAccountEnv,
  recoverClaudeLaunchArgs,
  CLAUDE_PICKER_NOTICE,
  type SwitchAccountResult
} from '@shared/sessions/claudeSwitch'
import {
  hasClaudeTranscript,
  readClaudeSession,
  readProcessIdentities,
  claudeInterruptionMessage,
  type ClaudeSessionEvidence,
  type ProcessIdentity
} from './claudeSession'
import { profileLaunchEnv } from '../presets/claudeProfileConfig'
import { liveLoginCounts, loginKey, legacyClaudeProfileId } from '@shared/sessions/sharedLogins'
import { isProfileId } from '@shared/agents/profiles'

export type TmuxApi = typeof tmuxDefault
export type PaneInputState = Omit<ClaudeSessionEvidence, 'pid'>
type RestoreResult = { ok: boolean; message?: string; newId?: string }

export interface SpawnedSession extends SessionRecord {
  sandbox: {
    requested: SandboxLevel
    applied: boolean
    note?: string
  }
  /** Set when recording folder trust before launch failed; the pane still launched. */
  folderTrust?: string
}

/** The one column list behind every session read, so a full scan and a point lookup can never drift. */
const SESSION_COLUMNS =
  'id,project_id as projectId,preset_id as presetId,tmux_name as tmuxName,cwd,title,callsign,status,created_at as createdAt,last_seen_at as lastSeenAt,branch,origin_root as originRoot,task,owner,task_state as taskState,account_email as accountEmail,account_profile_id as accountProfileId,claude_session_id as claudeSessionId,account_verified_after as accountVerifiedAfter,account_identity_unverified as accountIdentityUnverified,pane_label as paneLabel,launch_preset_id as launchPresetId,last_output as lastOutput,last_exit_code as lastExitCode'

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9_]/g, '_')
}

// Like sanitize but keeps hyphens/dots — for human-readable path segments and branch names.
export function pathSafe(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9._-]/g, '_')
  // '.', '..', or empty is a relative-path token — as a worktree/branch segment it would traverse
  // out of the worktree base or collide (a project literally named ".." escaped it). Never emit one.
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned
}

function makeTmuxName(projectId: string | null, presetId: string): string {
  const proj = sanitize(projectId ?? 'noproj').slice(0, 16)
  const short = uuid().slice(0, 8)
  return `mc_${proj}_${sanitize(presetId)}_${short}`
}

export interface SpawnOptions {
  isolate?: boolean
  projectName?: string
  openingPrompt?: string
  /** Explicit voice name ("Don Juan de Marco") — overrides the auto-drafted one. */
  callsign?: string
  owner?: string | null
  task?: string | null
  /**
   * Revive of an isolated worker: reuse its existing worktree (passed as cwd) and carry the
   *  original branch/originRoot so MergeService still treats it as isolated.
   */
  inheritIsolation?: { branch: string | null; originRoot: string | null }
  /** Launch the preset with THESE args instead of its own — used by reopen() to relaunch a Codex
   *  orchestrator as `codex resume …` (same command + env, resume subcommand + its -c config). */
  argsOverride?: string[]
  /** Prepend these args to the preset's OWN args (keeping --mcp-config etc.) — used by
   *  explicit conversation restoration to add `--resume` while an orchestrator KEEPS its product MCP config. */
  argsPrepend?: string[]
  /** Extra environment merged over the preset. Managed profiles are prepared afterward. */
  envOverride?: Record<string, string>
  /** Sign-in panes use a worker preset but must preserve the selected profile on restore. */
  claudeProfileId?: string | null
  /** Narrow the learning scopes projected into this agent's brief. undefined = the preset's own
   *  contextScopes, else ALL durable scopes through the size governor (amended default);
   *  ['x'] = core+x; [] = no learnings at all. */
  contextScopes?: string[]
  /** Explicit confinement request. Wins over the preset default, then the role default. */
  sandbox?: SandboxLevel
  launchPresetId?: string
  claudeOverrides?: ClaudeLaunchOverrides
}

export class SessionManager {
  private starting = new Set<string>()
  private switching = new Set<string>()
  /** Invalidate observations of the OLD process even if they finish after the switch does. */
  private switchGeneration = new Map<string, number>()

  constructor(
    private db: DB,
    private presets: PresetRegistry,
    private tmux: TmuxApi = tmuxDefault,
    private context: ContextProvider = new ContextProvider(undefined, new StandardsStore(db)),
    private now: () => number = () => Date.now(),
    private worktreeBase: string = join(homedir(), '.vibechemy', 'worktrees'),
    private activity: ActivityLog = new ActivityLog(db, now)
  ) {}

  /** Wired by boot; tests inject a scratch implementation. All profile launch paths meet here. */
  prepareClaudeProfile: (id: string) => Promise<Record<string, string>> = async () => {
    throw new Error('Claude profile preparation is not configured')
  }

  /** True when trust was absent; only those launches need the dialog fallback. */
  trustClaudeFolder: (profileId: string | null, cwd: string) => Promise<boolean> = async () => true

  refreshClaudeIdentity: (profileId: string | null) => Promise<number> = async () => 0

  /** Badge freshness is cosmetic: it must never block a launch or its rollback. */
  async requestClaudeIdentityRefresh(profileId: string | null): Promise<{ at: number; unverified: boolean }> {
    try {
      return { at: await this.refreshClaudeIdentity(profileId), unverified: false }
    } catch (error) {
      console.warn('[sessions] Claude identity refresh failed; launching with identity unverified:', error)
      return { at: Date.now(), unverified: true }
    }
  }

  claudeHome = homedir()
  private profileBaseSet: string | null = null
  /** The folder holding profiles/<id>: the base the launch prepares. Boot sets it; until then it follows claudeHome. */
  get profileBase(): string {
    return this.profileBaseSet ?? join(this.claudeHome, '.vibechemy')
  }
  set profileBase(base: string) {
    this.profileBaseSet = base
  }
  claudeConfigDir(profileId: string | null): string {
    return profileId
      ? profileLaunchEnv(this.profileBase, profileId).CLAUDE_CONFIG_DIR
      : join(this.claudeHome, '.claude')
  }
  hasClaudeTranscript = (profileId: string | null, id: string): Promise<boolean> =>
    hasClaudeTranscript(this.claudeConfigDir(profileId), id)
  validateClaudeAccount: (id: string | null) => void = (id) => {
    if (id && !this.presets.list().some((p) => p.claudeProfileId === id && isClaudeCli(p.command)))
      throw new Error('Unknown Claude profile')
  }
  claudeLoginLabel: (id: string | null) => string = (id) => id ?? 'Default login'
  claudeLoginStatus: (profileId: string | null) => Promise<'signed-in' | 'signed-out' | 'unknown'> = async () =>
    'unknown'
  onUnexpectedExit: (id: string) => void = () => {}

  startupOverrides: Partial<Pick<StartupProbe, 'durationMs' | 'pollMs' | 'now' | 'delay'>> = {}

  /**
   * Billing-identity capture hook: the CURRENT default-credential
   *  Claude login (identity only — never tokens). index.ts wires the login watch here; the
   *  () => null default keeps tests hermetic (no real ~/.claude.json read). Read once per
   *  claude-family spawn and stamped on the session row.
   */
  accountIdentity: () => string | null = () => null

  /** PID-bound evidence, injectable so unit tests never read operator config/session directories. */
  claudeProcesses = readProcessIdentities
  discoverClaudeConversation: (
    row: SessionRecord,
    panePid: number,
    processes?: ProcessIdentity[]
  ) => Promise<ClaudeSessionEvidence> = (row, pid, processes) => {
    const configDir = row.accountProfileId
      ? this.claudeConfigDir(row.accountProfileId)
      : (this.presets.get(row.presetId)?.env.CLAUDE_CONFIG_DIR ?? this.claudeConfigDir(null))
    // Legacy profile panes predate the private config and still have their registry in ~/.claude.
    return readClaudeSession(
      pid,
      !row.accountProfileId && row.presetId.startsWith('profile-') ? this.claudeConfigDir(null) : configDir,
      processes
    )
  }

  /** Read the CLI's own state before a send; non-Claude panes have no such registry. */
  async paneInputState(workerId: string): Promise<PaneInputState | null> {
    const row = this.rowById(workerId)
    if (!row || !isClaudeCli(this.panePreset(row)?.command ?? '')) return null
    const pane = await this.tmux.paneIdentity(row.tmuxName)
    if (!pane || pane.pid === null) return { state: 'unknown', sessionId: null }
    const { state, sessionId, waitingFor, lastActivityAt, paneName } = await this.discoverClaudeConversation(
      row,
      pane.pid
    )
    return this.withTrustQuestion(row.tmuxName, { state, sessionId, waitingFor, lastActivityAt, paneName })
  }

  /** Claude writes no registry entry while its folder-trust question is up, so only the pane shows it. */
  private async withTrustQuestion(tmuxName: string, input: PaneInputState): Promise<PaneInputState> {
    if (input.state !== 'unknown' || input.sessionId !== null) return input
    const pane = await this.tmux.capturePane(tmuxName, TRUST_TAIL_LINES).catch(() => '')
    const waitingFor = trustQuestionOnScreen(pane)
    return waitingFor ? { ...input, state: 'waiting', waitingFor } : input
  }

  /** Machine headroom (pty slots, memory level) — stamped on spawn failures and spawn_worker replies.
   *  The shared, 5 s-cached probe by default; overridable in tests. */
  headroom: () => Promise<Headroom> = probeHeadroom

  /** Spawnable worker presets (excludes orchestrator leads) — for the list_presets control-plane tool. */
  listPresets(): Preset[] {
    return this.presets.spawnable()
  }

  /** Resolve a preset id forgivingly (exact, else unique fuzzy); throws a clear listing error. */
  resolvePreset(id: string): Preset {
    return this.presets.resolve(id)
  }

  /** Spawns in progress per Claude account: held from the moment a spawn selects the account until it ends. */
  private accountReservations = new Map<string, number>()
  /** Windows only: failed starts on an account whose program may still run (the host was asked to start it, and its
   *  stop was not confirmed): the account stays in use until the app restarts. */
  private unconfirmedStops = new Map<string, number>()
  /** How long a stop and its check after a failed start may take before the stop counts as unconfirmed. */
  stopConfirmMs = 10_000
  /** The platform whose rules a failed start follows; tests set it. */
  platform: NodeJS.Platform = process.platform

  /** Who holds this Claude account now. `panes`: spawns in progress (reserved synchronously when a spawn selects the
   *  account, released on every way out of it) plus live panes (running or detached); a pane that is still starting is
   *  counted once, by its spawn's reservation. `unconfirmed` (Windows): failed starts whose program may still run. A Windows
   *  account removal refuses while either is above zero. */
  accountInUse(profileId: string): { panes: number; unconfirmed: number } {
    return {
      panes: (this.accountReservations.get(profileId) ?? 0) + (liveLoginCounts(this.list())[profileId] ?? 0),
      unconfirmed: this.unconfirmedStops.get(profileId) ?? 0
    }
  }

  /** Windows, after a failed start on an account the host was asked to run: true only when its stop is confirmed. The
   *  stop call itself must return within stopConfirmMs: a stop that throws or runs past the limit is never confirmed,
   *  whatever a later lookup says, because the host forgets a session whose program it could not stop. A stop that
   *  returned is confirmed only when the host then reports no session by that name, also within stopConfirmMs. (The
   *  host answers a stop for a session it does not know, one that was never made, with success.) */
  private async stoppedAfterFailure(tmuxName: string): Promise<boolean> {
    const TIMED_OUT = Symbol('timed out')
    const within = async <T>(work: () => Promise<T>): Promise<T | typeof TIMED_OUT> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          work(),
          new Promise<typeof TIMED_OUT>((done) => {
            timer = setTimeout(() => done(TIMED_OUT), this.stopConfirmMs)
            timer.unref?.()
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    try {
      if ((await within(() => this.tmux.killSession(tmuxName))) === TIMED_OUT) return false
    } catch {
      return false
    }
    try {
      return (await within(() => this.tmux.hasSession(tmuxName))) === false
    } catch {
      return false
    }
  }

  private spawnAccount(presetId: string, opts: SpawnOptions): string | null {
    return opts.claudeProfileId !== undefined
      ? opts.claudeProfileId
      : (this.presets.get(presetId)?.claudeProfileId ?? null)
  }

  async spawn(
    presetId: string,
    cwd: string,
    projectId: string | null,
    opts: SpawnOptions = {}
  ): Promise<SpawnedSession> {
    // Reserve before the first await, so a removal never misses a spawn that has selected its account.
    const account = this.spawnAccount(presetId, opts)
    if (account) this.accountReservations.set(account, (this.accountReservations.get(account) ?? 0) + 1)
    try {
      return await this.spawnReserved(presetId, cwd, projectId, opts)
    } finally {
      if (account) {
        const left = (this.accountReservations.get(account) ?? 1) - 1
        if (left > 0) this.accountReservations.set(account, left)
        else this.accountReservations.delete(account)
      }
    }
  }

  private async spawnReserved(
    presetId: string,
    cwd: string,
    projectId: string | null,
    opts: SpawnOptions
  ): Promise<SpawnedSession> {
    const preset = this.presets.get(presetId)
    if (!preset) throw new Error(`Unknown preset: ${presetId}`)

    if (isClaudeCli(preset.command) && preset.id.startsWith('custom-')) {
      validateCustomClaudeArgs(preset.args)
      if (!opts.claudeOverrides) validateCustomClaudeArgs(opts.argsOverride ?? [])
    }
    // Fail preparation before creating a worktree/branch that has no session row to own it.
    const accountProfileId = this.spawnAccount(presetId, opts)
    let profileEnv: Record<string, string> = {}
    if (accountProfileId) {
      try {
        if (!isClaudeCli(preset.command)) throw new Error('Claude profile requires the Claude CLI')
        profileEnv = await this.prepareClaudeProfile(accountProfileId)
      } catch (error) {
        throw claudeProfileFailure(accountProfileId, error)
      }
    }

    // Optionally isolate the agent in its own git worktree, branched off the repo's current HEAD.
    // Never isolate a shell (it's usually used to run the dev server / poke the real tree) or an
    // orchestrator (a lead works through tools, not a worktree) — a worktree for them is pointless.
    const isolatable = !!opts.isolate && preset.id !== 'shell' && !preset.isOrchestrator
    let runCwd = cwd
    let branch: string | undefined
    if (isolatable && (await isGitRepo(cwd))) {
      const short = uuid().slice(0, 8)
      branch = `${PRODUCT_IDENTITY.worktreeBranchPrefix}${pathSafe(presetId)}-${short}`
      const folder = pathSafe(opts.projectName ?? projectId ?? 'scratch')
      const worktreePath = join(this.worktreeBase, folder, short)
      const base = await currentRef(cwd)
      await addWorktree(cwd, worktreePath, branch, base)
      // Give a worker its own node_modules so changes to dependencies cannot overwrite the original
      // repository’s binaries. An APFS copy-on-write clone avoids a full copy. If cloning fails,
      // fall back to the shared symlink and allow the spawn to proceed.
      await provisionNodeModules(cwd, worktreePath)
      runCwd = worktreePath
    }

    // Memory is read from the project root (cwd) and projected into runCwd (the worktree when isolated).
    // Learnings selection: explicit per-spawn scopes win, else the preset's default, else ALL scopes.
    await this.context.prepare(preset.command, cwd, projectId, runCwd, {
      contextScopes: opts.contextScopes ?? preset.contextScopes
    })

    const tmuxName = makeTmuxName(projectId, presetId)
    const baseArgs = [
      ...(opts.argsOverride ?? (opts.argsPrepend ? [...opts.argsPrepend, ...preset.args] : preset.args))
    ]
    // Only a worktree created by Vibechemy (or its recorded revive) gets automatic workspace trust.
    if (
      (branch || opts.inheritIsolation?.branch) &&
      basename(preset.command) === 'cursor-agent' &&
      !baseArgs.includes('--trust')
    )
      baseArgs.unshift('--trust')
    const requestedSandbox =
      opts.sandbox ??
      preset.sandbox ??
      (presetRequestsFullAccess(preset.command, baseArgs) ? 'full' : preset.isOrchestrator ? 'full' : 'workspace-write')
    const sandbox =
      opts.claudeOverrides?.legacy && isClaudeCli(preset.command)
        ? { args: baseArgs, applied: false, note: 'Preserved legacy Claude permission arguments' }
        : applySandboxToArgs(preset.command, baseArgs, requestedSandbox)
    const claude = isClaudeCli(preset.command)
    const resumeAt = sandbox.args.findIndex((a) => a === '--resume' || a === '-r')
    const resume = resumeAt >= 0
    const requestedId = resume ? sandbox.args[resumeAt + 1] : undefined
    const claudeSessionId = claude
      ? resume
        ? requestedId && !requestedId.startsWith('-')
          ? requestedId
          : null
        : uuid()
      : null
    // Switching an account can change the chip's preset ID. The original role still owns its tools.
    const launchRole = opts.launchPresetId ? (this.presets.get(opts.launchPresetId) ?? preset) : preset
    const launchPreset = {
      ...preset,
      envFromFile: launchRole.envFromFile,
      args: claude ? claudeConversationArgs(sandbox.args, claudeSessionId, resume) : sandbox.args,
      env: {
        ...(claude && opts.claudeProfileId === null ? withoutAccountEnv(preset.env) : preset.env),
        ...opts.envOverride,
        ...profileEnv
      }
    }
    const command = this.launchCommand(launchPreset)
    const identityRefresh = claude ? await this.requestClaudeIdentityRefresh(accountProfileId) : null
    const accountVerifiedAfter = identityRefresh?.at ?? null
    const accountIdentityUnverified = identityRefresh?.unverified ?? false
    const ts = this.now()
    // Workers receive a unique callsign at spawn. Leads and plain shells start unnamed unless the
    // caller supplies opts.callsign, which takes precedence.
    const isLead = !!preset.isOrchestrator
    const autoName =
      opts.callsign?.trim().slice(0, 24) ||
      (isLead || presetId === 'shell'
        ? null
        : pickCallsign(
            this.allRows()
              .filter((r) => r.status === 'running' || r.status === 'detached')
              .map((r) => r.callsign ?? '')
              .filter(Boolean)
          ))
    // Isolation on the record: a fresh worktree sets `branch` (above); a REVIVE of an isolated
    // worker reuses its existing worktree (cwd) and inherits the original branch/originRoot so
    // MergeService still recognizes it as isolated for merge/discard.
    const recBranch = branch ?? opts.inheritIsolation?.branch ?? null
    const recOriginRoot = branch ? cwd : (opts.inheritIsolation?.originRoot ?? null)
    // Billing identity AT SPAWN: default-credential claude panes stamp the
    // current login on the row so the header badge stays truthful even after a later /login swap.
    // Profile presets redirect creds via env, so shouldCaptureAccount skips them (private config identity is read live).
    const accountEmail = shouldCaptureAccount(launchPreset.command, launchPreset.env) ? this.accountIdentity() : null
    const paneLabel = claude
      ? claudePaneLabel(accountProfileId ? this.claudeLoginLabel(accountProfileId) : 'Claude', launchPreset.args)
      : null
    const rec: SpawnedSession = {
      id: uuid(),
      projectId,
      presetId,
      tmuxName,
      cwd: runCwd,
      title: recBranch ? `${preset.name} · ${recBranch}` : preset.name,
      callsign: autoName,
      status: 'running',
      createdAt: ts,
      lastSeenAt: ts,
      branch: recBranch,
      originRoot: recOriginRoot,
      accountEmail,
      accountProfileId,
      claudeSessionId,
      accountVerifiedAfter,
      accountIdentityUnverified,
      paneLabel,
      launchPresetId: opts.launchPresetId ?? presetId,
      isClaude: claude,
      sandbox: {
        requested: requestedSandbox,
        applied: sandbox.applied,
        ...(sandbox.note ? { note: sandbox.note } : {})
      }
    }
    this.db
      .prepare(
        'INSERT INTO sessions (id,project_id,preset_id,tmux_name,cwd,title,callsign,status,created_at,last_seen_at,branch,origin_root,account_email,account_profile_id,claude_session_id,claude_launch_args,account_verified_after,account_identity_unverified,pane_label,launch_preset_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
      )
      .run(
        rec.id,
        rec.projectId,
        rec.presetId,
        rec.tmuxName,
        rec.cwd,
        rec.title,
        rec.callsign ?? null,
        rec.status,
        rec.createdAt,
        rec.lastSeenAt,
        rec.branch ?? null,
        rec.originRoot ?? null,
        rec.accountEmail ?? null,
        rec.accountProfileId ?? null,
        claudeSessionId,
        claude
          ? JSON.stringify(opts.claudeOverrides ?? saveClaudeOverrides(preset, opts.argsOverride, opts.sandbox))
          : null,
        accountVerifiedAfter,
        Number(accountIdentityUnverified),
        paneLabel,
        rec.launchPresetId
      )
    if (opts.owner != null || opts.task != null) {
      this.setMeta(rec.id, { owner: opts.owner ?? null, task: opts.task ?? null })
    }
    const opening = opts.openingPrompt ?? preset.openingPrompt
    this.starting.add(rec.id)
    let asked = false
    try {
      // These spawns already accept folder trust before typing their first turn. Persist it
      // before launch: a short/narrow viewer may hide the dialog's affirmative option.
      // Profile preparation still precedes worktree creation; this best-effort write uses
      // the final cwd after its owning row exists, and never prevents the pane from launching.
      if (claude && (opts.task?.trim() || opening?.trim())) {
        try {
          await this.trustClaudeFolder(accountProfileId, runCwd)
        } catch (error) {
          console.warn('[sessions] Folder trust before spawn failed; checking the launch dialog:', error)
          rec.folderTrust = `not recorded: ${String(error)}`
        }
      }
      asked = true
      await this.tmux.newDetachedSession(tmuxName, runCwd, command, true, launchPreset.envFromFile)
      await verifyStartup(tmuxName, {
        live: this.tmux.isPaneLive,
        capture: this.tmux.capturePane,
        ...this.startupOverrides
      })
      await this.tmux.releaseStartupOutput?.(tmuxName)
    } catch (error) {
      // Retain the worktree metadata so a failed launch can be inspected or discarded. Save the
      // diagnostic for every failure, including a tmux fork error that occurs before startup output
      // is available.
      const raw = String(error)
      const startupOutput = error instanceof StartupExitError ? error.output : ''
      this.db
        .prepare(
          "UPDATE sessions SET status=?, task_state=?, last_output=?, last_seen_at=? WHERE id=? AND status='running'"
        )
        .run('failed', 'done', startupOutput.trim() ? startupOutput : boundLastOutput(raw), this.now(), rec.id)
      if (asked && accountProfileId && this.platform === 'win32') {
        // A Windows account pane the host was asked to start: its program may run on, and an account removal deletes
        // the sign-in file under it. Until the stop is confirmed the account stays in use, until restart.
        if (!(await this.stoppedAfterFailure(tmuxName)))
          this.unconfirmedStops.set(accountProfileId, (this.unconfirmedStops.get(accountProfileId) ?? 0) + 1)
      } else await this.tmux.killSession(tmuxName).catch(() => {})
      // An activity row outlives the session row's discard: the failure, its classification and the
      // machine headroom at that moment stay attributable after the card is gone.
      const headroom = await this.headroom().catch(() => null)
      const failureText = startupOutput.trim() ? `Process exited during startup: ${startupOutput.trim()}` : raw
      const d = diagnoseFailure(failureText, headroom)
      this.activity.record({
        projectId,
        kind: 'spawn_failed',
        presetId: preset.id,
        branch: branch ?? null,
        summary: `Spawn of ${preset.name} failed: ${d.message}`,
        meta: { sessionId: rec.id, kind: d.kind, message: d.message, raw: boundLastOutput(raw), headroom }
      })
      throw error
    } finally {
      this.starting.delete(rec.id)
    }

    // For a lead without a system-prompt flag, type its briefing as the first turn when the pane is
    // ready. opts.openingPrompt overrides the preset default. Injection is best-effort after
    // startup succeeds.
    if (opening && opening.trim()) {
      this.scheduleOpeningPrompt(tmuxName, opening.trim())
    }

    this.activity.record({
      projectId,
      kind: 'spawn',
      presetId: preset.id,
      branch: branch ?? null,
      summary: `Spawned ${preset.name}${branch ? ` on ${branch}` : ''}`
    })
    return rec
  }

  private launchCommand(preset: Preset): string {
    const command = this.presets.buildLaunchCommand(preset)
    // tmux's server environment survives pane relaunches. Default login must not inherit a
    // profile selector from the server, even when Vibechemy itself was started inside a profile shell.
    return isClaudeCli(preset.command)
      ? `env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR ${command}`
      : command
  }

  private savedClaudeOverrides(row: SessionRecord, preset: Preset): ClaudeLaunchOverrides {
    const stored = this.db.prepare('SELECT claude_launch_args AS args FROM sessions WHERE id=?').get(row.id) as
      | { args: string | null }
      | undefined
    if (!stored?.args) return saveClaudeOverrides(preset, undefined)
    const launch = JSON.parse(stored.args)
    if (
      (launch.legacy !== undefined && launch.legacy !== true) ||
      !Array.isArray(launch.args) ||
      !launch.args.every((a: unknown) => typeof a === 'string') ||
      (launch.sandbox !== undefined && !['read-only', 'workspace-write', 'full'].includes(launch.sandbox)) ||
      (launch.custom !== undefined &&
        (!Array.isArray(launch.custom) || !launch.custom.every((a: unknown) => typeof a === 'string')))
    )
      throw new Error('Invalid saved Claude launch arguments')
    // The operator's running model/permissions are authoritative even when v1 mixed them
    // with role defaults. Only role-owned briefing and MCP config are rebuilt.
    return launch.version === 2 ? launch : saveLegacyClaudeOverrides(launch.args, launch.sandbox)
  }

  private currentClaudePreset(row: SessionRecord, preset: Preset): Preset {
    return this.presets.get(row.launchPresetId ?? row.presetId) ?? preset
  }

  private panePreset(row: Pick<SessionRecord, 'presetId'>): Preset | undefined {
    // Removing a roster entry also removes its chips; its live panes still need a rescue path.
    return (
      this.presets.get(row.presetId) ??
      (row.presetId.startsWith('profile-')
        ? this.presets.get(switchPresetId(row.presetId, row.presetId.endsWith('-orch')))
        : undefined)
    )
  }

  private async sourceClaudeEnv(row: SessionRecord): Promise<Record<string, string>> {
    const id = row.accountProfileId ?? legacyClaudeProfileId(row)
    if (!id) return {}
    const env = profileLaunchEnv(this.profileBase, id)
    if (!row.accountProfileId) return { CLAUDE_SECURESTORAGE_CONFIG_DIR: env.CLAUDE_SECURESTORAGE_CONFIG_DIR }
    try {
      this.validateClaudeAccount(id)
    } catch {
      // Deleted profiles keep their existing config/store. Do not recreate or synchronize them.
      return env
    }
    return this.prepareClaudeProfile(id)
  }

  private savedClaudeLaunch(row: SessionRecord, preset: Preset): { args: string[]; sandbox: SandboxLevel } {
    const role = this.currentClaudePreset(row, preset)
    return restoreClaudeLaunch(role, this.savedClaudeOverrides(row, role))
  }

  async switchAccount(id: string, profileId: string | null, interruptConfirmed = false): Promise<SwitchAccountResult> {
    if (profileId !== null && !isProfileId(profileId)) return { ok: false, message: 'Invalid Claude profile id' }
    if (this.switching.has(id)) return { ok: false, message: 'This pane is already switching accounts' }
    this.switching.add(id)
    let launched = false
    let rollback:
      | { row: SessionRecord; paneId: string; command: string; envFromFile?: Preset['envFromFile'] }
      | undefined
    try {
      const row = this.rowById(id)
      if (!row || !['running', 'detached'].includes(row.status))
        return { ok: false, message: 'This pane is no longer running' }
      const preset = this.panePreset(row)
      if (!preset || !isClaudeCli(preset.command))
        return { ok: false, message: 'Switch account requires a Claude pane' }
      this.validateClaudeAccount(profileId)
      if (loginKey(row) === (profileId ?? '@default') && !legacyClaudeProfileId(row))
        return { ok: false, message: 'This pane already uses the selected login' }
      const targetLoginStatus = await this.claudeLoginStatus(profileId)
      if (targetLoginStatus === 'signed-out')
        return { ok: false, message: 'The target login is signed out. Sign in from Settings before switching.' }
      const pane = await this.tmux.paneIdentity(row.tmuxName)
      if (!pane || pane.pid === null || !(await this.tmux.isPaneLive(pane.paneId)))
        return { ok: false, message: 'This pane is no longer running' }
      const evidence = await this.discoverClaudeConversation(row, pane.pid)
      if (evidence.state !== 'idle' && !interruptConfirmed)
        return {
          ok: false,
          requiresConfirmation: true,
          message: claudeInterruptionMessage(evidence)
        }
      const env = profileId ? await this.prepareClaudeProfile(profileId) : {}
      const sourceEnv = await this.sourceClaudeEnv(row)
      const checkTrustPrompt = await this.trustClaudeFolder(profileId, row.cwd).catch((error) => {
        console.warn('[sessions] Folder trust carry failed; checking the launch dialog:', error)
        return true
      })
      const role = this.currentClaudePreset(row, preset)
      let overrides = this.savedClaudeOverrides(row, role)
      const stored = this.db.prepare('SELECT claude_launch_args AS args FROM sessions WHERE id=?').get(id) as {
        args: string | null
      }
      if (!stored.args) {
        const args = recoverClaudeLaunchArgs(await this.tmux.paneStartCommand(pane.paneId))
        if (!args)
          throw new Error(
            'Cannot safely recover this pane’s original Claude launch arguments. Reopen it before switching accounts.'
          )
        overrides = saveLegacyClaudeOverrides(args)
      }
      const args = restoreClaudeLaunch(role, overrides).args
      const presetId = switchPresetId(row.presetId, !!preset.isOrchestrator)
      if (!this.presets.get(presetId)) throw new Error(`Missing role preset: ${presetId}`)
      // Refresh evidence after preparation (which may wait on a config lock); /clear or a new
      // turn can occur while awaiting it. A confirmed interruption still needs the CURRENT id.
      const current = await this.discoverClaudeConversation(row, pane.pid)
      if (current.state !== 'idle' && !interruptConfirmed)
        return {
          ok: false,
          requiresConfirmation: true,
          message: claudeInterruptionMessage(current)
        }
      const fresh = this.rowById(id)
      if (!fresh || fresh.status !== row.status)
        return { ok: false, message: 'The pane was closed while preparing the switch' }
      const still = await this.tmux.paneIdentity(row.tmuxName)
      if (!still || still.paneId !== pane.paneId || still.pid !== pane.pid)
        return { ok: false, message: 'The pane process changed; retry the switch' }
      if (this.rowById(id)?.status !== row.status)
        return { ok: false, message: 'The pane was closed while preparing the switch' }
      const originalResume =
        !current.sessionId || (await this.hasClaudeTranscript(row.accountProfileId ?? null, current.sessionId))
      rollback = {
        row,
        paneId: pane.paneId,
        envFromFile: role.envFromFile,
        command: this.launchCommand({
          ...preset,
          args: claudeConversationArgs(args, current.sessionId, originalResume),
          env: { ...withoutAccountEnv(preset.env), ...sourceEnv }
        })
      }
      const resume = !current.sessionId || (await this.hasClaudeTranscript(profileId, current.sessionId))
      let command = this.launchCommand({
        ...preset,
        args: claudeConversationArgs(args, current.sessionId, resume),
        env: { ...withoutAccountEnv(preset.env), ...env }
      })
      if (!current.sessionId) command = `printf '%s\\n' '${CLAUDE_PICKER_NOTICE}'; ${command}`
      const paneLabel = claudePaneLabel(profileId ? this.claudeLoginLabel(profileId) : 'Claude', args)
      const nextTitle = switchedPaneTitle(row, preset.name, paneLabel)
      const identityRefresh = await this.requestClaudeIdentityRefresh(profileId)
      this.switchGeneration.set(id, (this.switchGeneration.get(id) ?? 0) + 1)
      launched = true
      await this.tmux.respawnPane(pane.paneId, row.cwd, command, role.envFromFile)
      await verifyStartup(pane.paneId, {
        live: this.tmux.isPaneLive,
        capture: this.tmux.capturePane,
        ...this.startupOverrides
      })
      if (checkTrustPrompt) await this.acceptTrustPromptIfPresent(pane.paneId)
      const startupText = await this.tmux.capturePane(pane.paneId, 80)
      if (detectTrustPrompt(startupText) || trustQuestionOnScreen(startupText))
        throw new Error('Folder trust dialog is still open; conversation not resumed')
      if (targetLoginStatus === 'unknown' && hasClaudeSignedOutFooter(startupText))
        throw new Error('Target login is not authenticated: Not logged in · Run /login')
      await this.tmux.releaseStartupOutput?.(pane.paneId)
      this.db
        .prepare(
          'UPDATE sessions SET preset_id=?,account_profile_id=?,account_email=?,claude_session_id=?,claude_launch_args=?,account_verified_after=?,account_identity_unverified=?,pane_label=?,title=?,launch_preset_id=?,last_seen_at=? WHERE id=?'
        )
        .run(
          presetId,
          profileId,
          profileId ? null : this.accountIdentity(),
          current.sessionId,
          JSON.stringify(overrides),
          identityRefresh.at,
          Number(identityRefresh.unverified),
          paneLabel,
          nextTitle,
          row.launchPresetId ??
            (row.accountProfileId && preset.isOrchestrator && !row.presetId.startsWith('profile-')
              ? `profile-${row.accountProfileId}-orch`
              : row.presetId),
          this.now(),
          id
        )
      this.activity.record({
        kind: 'login',
        projectId: row.projectId,
        presetId,
        summary:
          profileId && legacyClaudeProfileId(row) === profileId
            ? `${row.callsign || row.title}: isolated onto its private ${this.claudeLoginLabel(profileId)} config`
            : `${row.callsign || row.title}: ${this.claudeLoginLabel(loginKey(row) === '@default' ? null : loginKey(row))} -> ${this.claudeLoginLabel(profileId)}`,
        meta: { sessionId: id, from: loginKey(row), to: profileId ?? '@default' }
      })
      return {
        ok: true,
        sessionId: id,
        conversationId: current.sessionId,
        picker: !current.sessionId,
        ...(current.sessionId ? {} : { message: CLAUDE_PICKER_NOTICE })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Both backends raise FileEnvError before replacing the running program.
      if (launched && rollback && !(error instanceof FileEnvError)) {
        try {
          // A legacy profile process owns only its store, not the Default config it shares.
          // Invalidating Default here could repopulate it with the profile's identity.
          const identityRefresh = legacyClaudeProfileId(rollback.row)
            ? { at: rollback.row.accountVerifiedAfter ?? 0, unverified: true }
            : await this.requestClaudeIdentityRefresh(rollback.row.accountProfileId ?? null)
          await this.tmux.respawnPane(rollback.paneId, rollback.row.cwd, rollback.command, rollback.envFromFile)
          await verifyStartup(rollback.paneId, {
            live: this.tmux.isPaneLive,
            capture: this.tmux.capturePane,
            ...this.startupOverrides
          })
          await this.tmux.releaseStartupOutput(rollback.paneId)
          this.db
            .prepare(
              'UPDATE sessions SET account_verified_after=?,account_identity_unverified=?,last_seen_at=? WHERE id=?'
            )
            .run(identityRefresh.at, Number(identityRefresh.unverified), this.now(), id)
          return { ok: false, rolledBack: true, message: `${message}. Restored the original account in this pane.` }
        } catch (restoreError) {
          // Neither screen text nor a failed census authorizes killing a process. Keep any
          // live/unknown rollback and report the verification failure to the operator.
          if (await this.tmux.isPaneLive(rollback.paneId).catch(() => true)) {
            await this.tmux.releaseStartupOutput(rollback.paneId).catch(() => {})
            return {
              ok: false,
              rolledBack: false,
              message: `${message}. Rollback could not be verified; live pane kept: ${String(restoreError)}`
            }
          }
          const output = boundLastOutput(
            `${error instanceof StartupExitError ? error.output : message}\nRollback failed: ${String(restoreError)}`
          )
          await this.tmux
            .killSession(rollback.row.tmuxName)
            .catch(() => this.tmux.releaseStartupOutput(rollback!.paneId).catch(() => {}))
          this.db
            .prepare('UPDATE sessions SET status=?,last_output=?,last_seen_at=? WHERE id=?')
            .run('exited', output, this.now(), id)
          this.onUnexpectedExit(id)
          return { ok: false, message: `${message}. Rollback failed; use Revive.`, rolledBack: false }
        }
      }
      return { ok: false, message }
    } finally {
      this.switching.delete(id)
    }
  }

  /**
   * Paste an opening prompt once the CLI has rendered a stable composer. Best-effort readiness;
   * sendKeys reports whether the prompt actually staged and cleared after Enter.
   */
  private scheduleOpeningPrompt(tmuxName: string, text: string): void {
    void this.sendOpeningPrompt(tmuxName, text).catch(() => {})
  }

  /** One readiness + trust seam for preset briefings and control-plane first tasks. */
  async sendOpeningPrompt(tmuxName: string, text: string): ReturnType<TmuxApi['sendKeys']> {
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE tmux_name=?`).get(tmuxName) as
      | SessionRecord
      | undefined
    const command = row ? (this.panePreset(row)?.command ?? '') : ''
    const claude = isClaudeCli(command)
    const ready = (snapshot: string): boolean =>
      hasCliComposer(command, snapshot) ||
      detectTrustPrompt(snapshot) !== null ||
      (claude && trustQuestionOnScreen(snapshot) !== null)
    await waitForPaneStable(tmuxName, {
      capture: (n, l) => this.tmux.capturePane(n, l),
      ready,
      ...this.paneStableOverrides
    })
    const pane = await this.acceptTrustPromptIfPresent(tmuxName, ready)
    // The task's own Enter would confirm whichever option is selected, "No, exit" by default.
    const waitingFor = pane === null || !claude ? null : trustQuestionOnScreen(pane)
    if (waitingFor) return { delivery: 'blocked-dialog', waitingFor }
    return this.tmux.sendKeys(tmuxName, text)
  }

  /**
   * Accept a first-run trust dialog if one is on screen, then wait for the pane to settle again.
   * No-op when no dialog is detected, which is the safe default: a miss just reproduces the old
   * behaviour, while a false positive would inject keystrokes into a working agent.
   * Returns the inspected pane text when nothing was answered, null after an answer.
   */
  private async acceptTrustPromptIfPresent(tmuxName: string, ready?: PaneStableOpts['ready']): Promise<string | null> {
    const pane = await this.tmux.capturePane(tmuxName, TRUST_TAIL_LINES).catch(() => '')
    const prompt = detectTrustPrompt(pane)
    if (!prompt) return pane
    for (const key of prompt.keys) await this.tmux.sendKey(tmuxName, key)
    // The CLI re-renders its banner after accepting; wait for that before typing the task.
    await waitForPaneStable(tmuxName, {
      capture: (n, l) => this.tmux.capturePane(n, l),
      ready,
      ...this.paneStableOverrides
    })
    return null
  }

  private allRows(): SessionRecord[] {
    return (this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions`).all() as SessionRecord[]).map((r) =>
      this.withCliKind(r)
    )
  }

  private withCliKind(row: SessionRecord): SessionRecord {
    return {
      ...row,
      accountIdentityUnverified: !!row.accountIdentityUnverified,
      isClaude: isClaudeCli(this.panePreset(row)?.command ?? '')
    }
  }

  private setStatus(id: string, status: SessionStatus): void {
    this.db
      .prepare('UPDATE sessions SET status=?, last_seen_at=? WHERE id=? AND status<>?')
      .run(status, this.now(), id, status)
  }

  /**
   * Rename the pane’s callsign. Dock tabs and the voice resolver use the session title, so a
   * renamed worker stays addressable.
   */
  rename(id: string, names: { title?: string; callsign?: string }): { ok: boolean; message?: string } {
    const title = names.title?.trim().slice(0, 60)
    const callsign = names.callsign?.trim().slice(0, 24)
    if (names.title !== undefined && !title) return { ok: false, message: 'empty title' }
    const sets: string[] = []
    const vals: (string | null)[] = []
    if (title) {
      sets.push('title=?')
      vals.push(title)
    }
    if (names.callsign !== undefined) {
      sets.push('callsign=?')
      vals.push(callsign || null) // clearing the callsign is legal
    }
    if (sets.length === 0) return { ok: false, message: 'nothing to change' }
    const r = this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id=?`).run(...vals, id)
    return r.changes > 0 ? { ok: true } : { ok: false, message: 'unknown session' }
  }

  /** Update live-session metadata; ended rows are immutable to delayed worker reports. */
  setMeta(id: string, patch: { task?: string | null; owner?: string | null; taskState?: TaskState | null }): boolean {
    const sets: string[] = []
    const vals: (string | null)[] = []
    if ('task' in patch) {
      sets.push('task=?')
      vals.push(patch.task ?? null)
    }
    if ('owner' in patch) {
      sets.push('owner=?')
      vals.push(patch.owner ?? null)
    }
    if ('taskState' in patch) {
      sets.push('task_state=?')
      vals.push(patch.taskState ?? null)
    }
    if (sets.length === 0) return this.list().some((row) => row.id === id)
    sets.push('last_seen_at=?')
    const result = this.db
      .prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id=? AND status IN ('running', 'detached')`)
      .run(...vals, this.now(), id)
    return result.changes > 0
  }

  list(): SessionRecord[] {
    return this.allRows().filter((r) => !this.starting.has(r.id) && (r.status === 'running' || r.status === 'detached'))
  }

  /**
   * Leftover isolated worktrees: sessions that have ended but whose git worktree + branch
   * still sit on disk (unmerged work from a closed terminal). These aren't reopenable
   * (the agent is gone) but their branches can be merged or discarded to reclaim space.
   */
  /** Ended isolated rows whose worktree has already been observed gone. A worktree never comes back
   *  for a finished row (a revive mints a new row), so one stat per row per process lifetime is
   *  enough. Cache missing worktrees so each roster refresh can skip their filesystem lookups. */
  private leftoverGone = new Set<string>()
  listLeftovers(): SessionRecord[] {
    const candidates = this.db
      .prepare(
        `SELECT ${SESSION_COLUMNS} FROM sessions WHERE status NOT IN ('running','detached') AND branch IS NOT NULL AND branch<>'' AND cwd IS NOT NULL AND cwd<>''`
      )
      .all() as SessionRecord[]
    return candidates.filter((r) => {
      if (this.leftoverGone.has(r.id)) return false
      if (existsSync(r.cwd)) return true
      this.leftoverGone.add(r.id)
      return false
    })
  }

  get(id: string): SessionRecord | undefined {
    return this.rowById(id)
  }

  // Sessions ended ON PURPOSE (UI close / merge / discard) — their exit events are
  // 'expected', so the renderer never tombstones them (revive-tombstones spec).
  private deliberateEnds = new Set<string>()

  /**
   * True if this session was ended on purpose rather than its CLI dying on its own. Consume-once:
   *  reading the flag also removes it, so `deliberateEnds` can't grow unbounded on an always-on
   *  app (the exit event that reads it fires exactly once per death).
   */
  wasDeliberate(id: string): boolean {
    return this.deliberateEnds.delete(id)
  }

  async kill(id: string): Promise<void> {
    const row = this.rowById(id)
    if (!row) return
    this.deliberateEnds.add(id) // BEFORE the tmux kill — the pty exit callback fires during it
    if (await this.tmux.hasSession(row.tmuxName)) await this.tmux.killSession(row.tmuxName)
    // A launch that FAILED stays 'failed' through discard/close; rewriting it to 'exited' erased the
    // only record that it never ran.
    if (row.status !== 'failed') this.setStatus(id, 'exited')
  }

  /**
   * The revive handler needs exited rows as well as live ones. Use a point lookup by ID because
   * scanning the roster on each call makes reconciliation quadratic.
   */
  rowById(id: string): SessionRecord | undefined {
    const row = this.db.prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id=?`).get(id) as
      | SessionRecord
      | undefined
    return row ? this.withCliKind(row) : undefined
  }

  // Dead sessions already revived this run — a tombstone can be revived exactly once.
  private revivedIds = new Set<string>()
  private restoresInFlight = new Map<string, Promise<RestoreResult>>()

  private restoreOnceAtATime(id: string, restore: () => Promise<RestoreResult>): Promise<RestoreResult> {
    const row = this.rowById(id)
    const key =
      row && this.presets.get(row.presetId)?.isOrchestrator
        ? `orchestrator:${closedOrchestratorKey(row)}`
        : `session:${id}`
    const existing = this.restoresInFlight.get(key)
    if (existing) return existing
    const pending = restore().finally(() => this.restoresInFlight.delete(key))
    this.restoresInFlight.set(key, pending)
    return pending
  }

  private rememberRevived(id: string): void {
    this.revivedIds.add(id)
    if (this.revivedIds.size > 500) {
      const oldest = this.revivedIds.values().next().value
      if (oldest !== undefined) this.revivedIds.delete(oldest)
    }
  }

  private hasLiveOrchestrator(row: SessionRecord): boolean {
    return (
      !!this.presets.get(row.presetId)?.isOrchestrator &&
      this.list().some((live) => closedOrchestratorKey(live) === closedOrchestratorKey(row))
    )
  }
  /** Test hook: shrink waitForPaneStable delays for revived panes. */
  paneStableOverrides: Partial<Pick<PaneStableOpts, 'floorMs' | 'pollMs' | 'maxWaitMs'>> = {}

  /**
   * Respawn an unexpectedly-dead session in place: same preset, same cwd (an isolated
   * worker's worktree still exists on disk), carrying owner/task metadata. For Claude
   * CLIs the preset opening prompt is suppressed and the resume picker opens at launch;
   * a recorded launch UUID alone cannot prove the final conversation after /clear.
   */
  revive(id: string, fallbackCwd?: string): Promise<RestoreResult> {
    return this.restoreOnceAtATime(id, () => this.reviveOnce(id, fallbackCwd))
  }

  private async reviveOnce(id: string, fallbackCwd?: string): Promise<RestoreResult> {
    const row = this.rowById(id)
    if (!row) return { ok: false, message: `unknown session: ${id}` }
    if (row.status !== 'exited' && row.status !== 'failed') return { ok: false, message: 'session is still running' }
    if (this.revivedIds.has(id)) return { ok: false, message: 'already revived this run' }
    if (this.hasLiveOrchestrator(row)) return { ok: false, message: 'orchestrator already running in this workspace' }
    const preset = this.presets.get(row.presetId)
    if (!preset) return { ok: false, message: `unknown preset: ${row.presetId}` }
    // If an isolated worker’s worktree is missing, refuse the revive. Falling back to the project
    // root while retaining the branch would make discard treat the project itself as a worktree.
    // Committed work remains on the branch for a fresh worker.
    if (row.branch && !existsSync(row.cwd)) {
      return { ok: false, message: 'worktree gone — its branch survives in the repo; spawn a fresh worker' }
    }
    const cwd = existsSync(row.cwd) ? row.cwd : fallbackCwd
    if (!cwd || !existsSync(cwd)) return { ok: false, message: 'working directory no longer exists' }
    const claude = isClaudeCli(preset.command)
    let rec: SessionRecord
    try {
      rec = await this.spawn(row.presetId, cwd, row.projectId, {
        launchPresetId: row.launchPresetId ?? row.presetId,
        owner: row.owner,
        task: row.task,
        ...(row.accountProfileId ? { claudeProfileId: row.accountProfileId } : {}),
        ...(claude
          ? {
              claudeOverrides: this.savedClaudeOverrides(row, this.currentClaudePreset(row, preset)),
              argsOverride: claudeConversationArgs(this.savedClaudeLaunch(row, preset).args, null, true),
              sandbox: this.savedClaudeLaunch(row, preset).sandbox
            }
          : {}),
        // Reuse the original worktree + carry its isolation so the revived pane stays merge/discardable — only when the original was isolated (row.branch set).
        ...(row.branch ? { inheritIsolation: { branch: row.branch, originRoot: row.originRoot ?? null } } : {}),
        // Claude revives open the picker — replaying an opening task would collide with it
        ...(claude ? { openingPrompt: '' } : {})
      })
    } catch (err) {
      return { ok: false, message: `respawn failed: ${String(err)}` } // guard NOT set — retry allowed
    }
    this.rememberRevived(id)
    return { ok: true, newId: rec.id }
  }

  /**
   * Recently-closed orchestrators (exited leads whose cwd still exists) — the reopen-tray candidates,
   * deduped by preset+cwd, newest first, within the recency window and minus anything the user
   * dismissed. Pure selection logic lives in `@shared/sessions/closedOrchestrators`; here we just
   * feed it live DB rows + the persisted dismiss map. Excludes slots that are live again (reopened).
   */
  listClosedOrchestrators(): SessionRecord[] {
    return selectClosedOrchestrators(this.allRows(), {
      isOrchestrator: (pid) => !!this.presets.get(pid)?.isOrchestrator,
      cwdExists: (cwd) => existsSync(cwd),
      dismissed: this.reopenDismissMap(),
      now: this.now()
    })
  }

  /**
   * Banish a closed orchestrator from the reopen tray (persisted across restarts). It only comes
   * back if a session is closed for the same preset+cwd slot AFTER now — a genuinely new close,
   * never an already-buried older one.
   */
  dismissClosedOrchestrator(id: string): { ok: boolean; message?: string } {
    const row = this.rowById(id)
    if (!row) return { ok: false, message: `unknown session: ${id}` }
    const map = this.reopenDismissMap()
    map[closedOrchestratorKey(row)] = Math.max(this.now(), row.lastSeenAt)
    new SettingsStore(this.db).set(SessionManager.REOPEN_DISMISS_KEY, JSON.stringify(map))
    return { ok: true }
  }

  private static readonly REOPEN_DISMISS_KEY = 'orchestrator.reopenDismissed'
  private reopenDismissMap(): ReopenDismissMap {
    try {
      const raw = new SettingsStore(this.db).get(SessionManager.REOPEN_DISMISS_KEY)
      if (!raw) return {}
      const parsed: unknown = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? (parsed as ReopenDismissMap) : {}
    } catch {
      return {}
    }
  }

  /**
   * Reopen a closed orchestrator, restoring BOTH its tools (respawned through the orchestrator
   * preset → the product MCP) and its conversation. Codex has no in-session /resume, so it
   * relaunches as `codex resume <its -c config>` (dropping the opening-prompt arg; the conversation
   * already carries the briefing) — the resume picker opens inside a pane that already has the
   * tools. Claude (and others) go through revive(), which respawns with the saved account/role args.
   */
  reopen(id: string): Promise<RestoreResult> {
    return this.restoreOnceAtATime(id, () => this.reopenOnce(id))
  }

  private async reopenOnce(id: string): Promise<RestoreResult> {
    const row = this.rowById(id)
    if (!row) return { ok: false, message: `unknown session: ${id}` }
    const preset = this.presets.get(row.presetId)
    if (!preset?.isOrchestrator) return { ok: false, message: 'not an orchestrator' }
    if (row.status !== 'exited' && row.status !== 'failed') return { ok: false, message: 'session is still running' }
    if (this.revivedIds.has(id)) return { ok: false, message: 'already revived this run' }
    if (this.hasLiveOrchestrator(row)) return { ok: false, message: 'orchestrator already running in this workspace' }
    if (!existsSync(row.cwd)) return { ok: false, message: 'working directory no longer exists' }
    if (preset.command === 'codex') {
      try {
        const rec = await this.spawn(row.presetId, row.cwd, row.projectId, {
          owner: row.owner,
          task: row.task,
          argsOverride: ['resume', ...(preset.args ?? []).slice(0, -1)],
          openingPrompt: ''
        })
        this.rememberRevived(id)
        return { ok: true, newId: rec.id }
      } catch (err) {
        return { ok: false, message: `reopen failed: ${String(err)}` }
      }
    }
    return this.reviveOnce(id)
  }

  /**
   * Called when a session's pty attach-client exits. If the tmux session is
   * actually gone (the program inside it exited), mark the record 'exited' so its
   * pane closes instead of lingering on a "[lost tty]" screen. A deliberate detach
   * leaves the tmux session alive, so it correctly stays 'running'.
   */
  /**
   * Mark a session exited only after its tmux session disappears. Return true on the
   * running-to-exited transition so a viewer detach cannot publish an exit event for a live pane.
   */
  async markExitedIfGone(id: string, exit?: PtyExitSnapshot): Promise<boolean> {
    if (this.switching.has(id)) return false
    const generation = this.switchGeneration.get(id)
    const row = this.rowById(id)
    if (!row || (row.status !== 'running' && row.status !== 'detached')) return false
    // Try capture-pane while tmux may still be finishing teardown. If it already disappeared, the
    // PtyBridge fallback is the bounded stream that was actually rendered. Deliberate closes never
    // retain a black box.
    const unexpected = !!exit && !this.deliberateEnds.has(id)
    const captured = unexpected ? await this.tmux.capturePane(row.tmuxName, LAST_OUTPUT_MAX_LINES).catch(() => '') : ''
    if (await this.tmux.isPaneLive(row.tmuxName)) return false // retained tmux session is not proof of a live process
    if (this.switching.has(id) || this.switchGeneration.get(id) !== generation) return false
    if (this.rowById(id)?.status !== row.status) return false // an explicit close/failure won during the probe
    if (unexpected) {
      const lastOutput = boundLastOutput(captured.trim() ? captured : exit.output)
      this.db
        .prepare('UPDATE sessions SET status=?, last_seen_at=?, last_output=?, last_exit_code=? WHERE id=?')
        .run('exited', this.now(), lastOutput || null, exit.exitCode, id)
    } else {
      this.setStatus(id, 'exited')
    }
    return true
  }

  /**
   * Roster reads must observe exits even without an attached viewer. Concurrent renderer and MCP
   * requests share one census so each refresh burst issues one tmux query and one set of database
   * reads.
   */
  private inflightLiveList: Promise<SessionRecord[]> | null = null
  async liveList(): Promise<SessionRecord[]> {
    if (this.inflightLiveList) return this.inflightLiveList
    this.inflightLiveList = (async () => {
      try {
        const census = await this.reconcile()
        if (!census.ok) throw new Error(census.error)
        return this.list()
      } finally {
        this.inflightLiveList = null
      }
    })()
    return this.inflightLiveList
  }

  /** MCP roster enrichment shares one tmux census and one process snapshot across all rows. */
  async liveListWithInputState(): Promise<Array<SessionRecord & { input: PaneInputState | null }>> {
    let activePids = new Map<string, number>()
    // On Windows one process-table read costs about a second: skip it when no Claude pane can use it.
    const isClaude = (row: SessionRecord): boolean => isClaudeCli(this.panePreset(row)?.command ?? '')
    const snapshot = (): Promise<ProcessIdentity[]> => this.claudeProcesses().catch(() => [] as ProcessIdentity[])
    const processSnapshot = this.list().some(isClaude) ? snapshot() : null
    const census = await this.reconcile(async () => {
      const result = await this.tmux.listInputPanes()
      if (result.ok) activePids = result.activePids
      return result
    })
    if (!census.ok) throw new Error(census.error)
    const rows = this.list()
    const processes = await (processSnapshot ?? (rows.some(isClaude) ? snapshot() : []))
    return Promise.all(
      rows.map(async (row) => {
        let input: PaneInputState | null = null
        if (isClaude(row)) {
          const pid = activePids.get(row.tmuxName)
          input = await this.withTrustQuestion(
            row.tmuxName,
            pid ? await this.discoverClaudeConversation(row, pid, processes) : { state: 'unknown', sessionId: null }
          )
        }
        return { ...row, input }
      })
    )
  }

  async reconcile(capture: () => Promise<LiveCensus> = () => this.tmux.listLiveSessions()): Promise<
    ({ ok: true } | { ok: false; error: string }) & {
      reattached: SessionRecord[]
      missing: SessionRecord[]
      orphans: string[]
    }
  > {
    // Snapshot rows before the async probe; newly launched rows belong to the next scan.
    const rows = this.allRows().filter((row) => !this.starting.has(row.id) && !this.switching.has(row.id))
    const generations = new Map(rows.map((r) => [r.id, this.switchGeneration.get(r.id)]))
    const census = await capture()
    if (!census.ok) {
      console.warn('[reconcile]', census.error)
      return { ...census, reattached: [], missing: [], orphans: [] }
    }
    const live = new Set(census.live)
    // Take one fresh snapshot after the asynchronous probe. A close or failure that completed
    // during the probe is visible here, and the remainder of the loop is synchronous. Re-reading
    // every row inside the loop makes reconciliation quadratic.
    const fresh = new Map(this.allRows().map((row) => [row.id, row]))
    const reattachedIds: string[] = []
    const missing: SessionRecord[] = []
    for (const r of rows) {
      if (this.switching.has(r.id) || this.switchGeneration.get(r.id) !== generations.get(r.id)) continue
      if (fresh.get(r.id)?.status !== r.status) continue // a close/failure won the race
      if (live.has(r.tmuxName)) {
        this.setStatus(r.id, 'running')
        reattachedIds.push(r.id)
      } else if (r.status === 'running' || r.status === 'detached') {
        this.setStatus(r.id, 'exited')
        missing.push(r)
      }
    }
    const after = new Map(this.allRows().map((row) => [row.id, row]))
    const reattached = reattachedIds.flatMap((id) => {
      const row = after.get(id)
      return row ? [row] : []
    })
    const known = new Set([...after.values()].map((r) => r.tmuxName))
    const orphans = [...live].filter((n) => n.startsWith('mc_') && !known.has(n))
    return { ok: true, reattached, missing, orphans }
  }
}
