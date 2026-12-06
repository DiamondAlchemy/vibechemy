import { ClaudeAccountRemovalRefused } from '@shared/agents/claudeProfileFailure'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  agentConfigSnapshot,
  applyConfigAction,
  type AgentConfigAction,
  type AgentConfigSnapshot
} from '@shared/agents/configOps'
import { applyModelToArgs } from '@shared/agents/models'
import type {
  ArtifactFile,
  KnowledgeEntry,
  KnowledgeType,
  StandardCategory,
  StandardEntry,
  TaskState
} from '@shared/types'
import { resolveArtifact } from '@shared/artifacts/resolve'
import { FileEnvError } from '@shared/sessionhost/protocol'
import { buildDigest, startOfDay } from '../activity/digest'
import type { ActivityLog } from '../activity/ActivityLog'
import type { MergeResult, DiffResult, MergeService } from '../git/MergeService'
import type { KnowledgeStore } from '../knowledge/KnowledgeStore'
import { renderScopedLearnings } from '../memory/scopes'
import { MemoryStore } from '../memory/MemoryStore'
import type { ProjectStore } from '../projects/ProjectStore'
import type { SessionManager, PaneInputState } from '../sessions/SessionManager'
import { isWorktreeDirty } from '../sessions/worktree'
import { CLAUDE_SWITCH_WINDOWS_REFUSAL } from '@shared/sessions/claudeSwitch'
import { sendKeys, sendKey, capturePane, isPaneLive, cancelCopyMode } from '../sessions/backend'
import type { SendResult } from '@shared/terminal/sendDelivery'
import { isDialogKey } from '@shared/terminal/dialogKeys'
import { expandTilde, findProjectByFolder, registerProjectFolder, type RegisteredProject } from '../projects/projectFolder'
import type { SandboxLevel } from '@shared/agents/sandbox'
import { diagnoseFailure, formatHeadroom, keepsOwnWords, type Headroom } from '@shared/sessions/spawnFailure'
import type { SettingsStore } from '../settings/SettingsStore'
import type { StandardsStore } from '../standards/StandardsStore'
import type { ArtifactsService } from '../artifacts/ArtifactsService'
import { ControlEventHub, type AwaitOptions, type AwaitResult, type ControlEventInput } from './ControlEventHub'
import { runWorkspacePrecheck } from './precheck'
import type { PrecheckResult } from '@shared/ipc'

export interface WorkerInfo {
  workerId: string
  preset: string
  branch: string | null
  status: string
  isolated: boolean
  cwd: string
  accountProfileId: string | null
  claudeSessionId: string | null
  tmuxName: string
  task: string | null
  taskState: TaskState | null
  owner: string | null
  inputState: PaneInputState['state'] | null
  waitingFor: string | null
  lastActivityAt: string | null
  paneName: string | null
}

export interface SpawnInfo {
  workerId: string
  branch: string | null
  cwd: string
  tmuxName: string
  sandbox: {
    requested: SandboxLevel
    applied: boolean
    note?: string
  }
  /** Machine headroom right after the spawn (pty slots used/max, memory level); null if unprobeable. */
  headroom: Headroom | null
  /** Present when Claude folder trust could not be recorded before launch. */
  folderTrust?: string
}

export interface SpawnWorkerOptions {
  presetId: string
  cwd?: string
  projectId?: string | null
  isolate?: boolean
  task?: string
  owner?: string | null
  /** Voice name for the pane ("Don Juan de Marco") — overrides the auto-drafted one. */
  callsign?: string
  /**
   * Run this worker on a SPECIFIC model (orchestrator's choice) — e.g. presetId
   *  claude-opus + model 'sonnet', or codex + model 'gpt-5.6-terra' + effort 'xhigh'.
   */
  model?: string
  /** Reasoning effort for CLIs that support it (codex). Ignored elsewhere. */
  effort?: string
  /** Narrow the learning scopes projected into this worker's brief: ['terminal'] = core+terminal,
   *  [] = no learnings, omitted = ALL durable scopes through the size governor (amended default). */
  contextScopes?: string[]
  /** Explicit confinement request; overrides the preset and role defaults. */
  sandbox?: SandboxLevel
}

/** Transport-independent business logic for the retained terminal orchestration core. */
export class ControlPlane {
  platform = process.platform
  private settingsWriter?: (key: string, value: string) => void

  constructor(
    private sessions: SessionManager,
    private mergeSvc: MergeService,
    private projects: ProjectStore,
    private notifyExit: (id: string) => void,
    private notifyChanged: () => void = () => {},
    private memory: MemoryStore = new MemoryStore(),
    private activity?: ActivityLog,
    private knowledge?: KnowledgeStore,
    private standards?: StandardsStore,
    private settings?: SettingsStore,
    private eventHub: ControlEventHub = new ControlEventHub(),
    private artifacts?: ArtifactsService,
    private notifyOpenArtifact?: (path: string) => void
  ) {}

  private recordEvent(event: ControlEventInput): void {
    this.eventHub.record(event)
  }

  installSettingsWriter(writer: (key: string, value: string) => void): void {
    this.settingsWriter = writer
  }

  getAgentConfig(): AgentConfigSnapshot {
    if (!this.settings) throw new Error('get_agent_config: settings not wired')
    return agentConfigSnapshot((key) => this.settings!.get(key), { redactCommands: true })
  }

  configureAgents(action: AgentConfigAction):
    | { ok: true; summary: string; config: AgentConfigSnapshot }
    | { ok: false; code: 'account_removal_refused'; message: string } {
    if (!this.settings) throw new Error('configure_agents: settings not wired')
    const writer = this.settingsWriter
    if (!writer) throw new Error('configure_agents: settings writer not installed yet')
    const { writes, summary } = applyConfigAction((k) => this.settings!.get(k), action, this.platform)
    try {
      for (const w of writes) writer(w.key, w.value)
    } catch (error) {
      // Windows refuses an account removal before saving anything; the sentence says what to do.
      if (error instanceof ClaudeAccountRemovalRefused)
        return { ok: false, code: 'account_removal_refused', message: error.message }
      throw error
    }
    return { ok: true, summary, config: this.getAgentConfig() }
  }

  awaitEvent(options: AwaitOptions): Promise<AwaitResult> {
    return this.eventHub.waitFor(options)
  }

  getMemory(projectId: string): {
    ok: boolean
    global?: string
    project?: string
    learnings?: string
    message?: string
  } {
    const project = this.projects.getProject(projectId)
    if (!project) return { ok: false, message: `Unknown project: ${projectId}` }
    return {
      ok: true,
      global: this.memory.readGlobal(),
      project: this.memory.readProject(project.rootPath),
      learnings: renderScopedLearnings(this.memory.readLearningsScoped(project.rootPath))
    }
  }

  noteLearning(projectId: string, text: string): { ok: boolean; message: string } {
    const project = this.projects.getProject(projectId)
    if (!project) return { ok: false, message: `Unknown project: ${projectId}` }
    if (!text.trim()) return { ok: false, message: 'note_learning: text is required' }
    this.memory.appendLearning(project.rootPath, text)
    return { ok: true, message: 'Learning recorded.' }
  }

  listProjects(): { id: string; name: string; rootPath: string }[] {
    return this.projects.listProjects().map((project) => ({
      id: project.id,
      name: project.name,
      rootPath: project.rootPath
    }))
  }

  /** Installed at boot: the SAME projects-changed notification the New project button sends, so a
   *  project registered over the control plane appears in the window without a reload. */
  private notifyProjects: () => void = () => {}
  installProjectsNotifier(notify: () => void): void {
    this.notifyProjects = notify
  }

  /** Installed at boot: the home and the data folder of every Vibechemy identity on this machine,
   *  which register_project refuses (with the runtime folder inside the home). Uninstalled, the home is
   *  os.homedir() and no data folder is checked. */
  private reservedFolders: { homeDir?: string; dataDirs?: string[] } = {}
  installReservedFolders(folders: { homeDir: string; dataDirs: string[] }): void {
    this.reservedFolders = { homeDir: folders.homeDir, dataDirs: [...folders.dataDirs] }
  }

  /** register_project: register an existing folder on THIS machine. An already registered folder is
   *  returned with existing:true and nothing is created or announced. Never creates the folder. */
  registerProject(input: { name: string; path: string }): RegisteredProject {
    let result: RegisteredProject
    try {
      result = registerProjectFolder(this.projects, input, this.reservedFolders)
    } catch (error) {
      throw new Error(`register_project: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
    if (!result.existing) this.notifyProjects()
    return result
  }

  listPresets(): Array<{ id: string; name: string; command: string }> {
    return this.sessions.listPresets().map((preset) => ({
      id: preset.id,
      name: preset.name,
      command: preset.command
    }))
  }

  dayDigest(options: { sinceMs?: number; projectId?: string | null } = {}): {
    ok: boolean
    since: number
    digest: string
  } {
    if (!this.activity) return { ok: false, since: 0, digest: 'Activity ledger unavailable.' }
    const since = options.sinceMs ?? startOfDay()
    const events = this.activity.since(since, options.projectId)
    const knowledge = this.knowledge ? this.knowledge.list({ projectId: options.projectId }) : []
    const nameOf = (projectId: string | null): string =>
      projectId ? (this.projects.getProject(projectId)?.name ?? 'Unknown project') : 'Scratch'
    return { ok: true, since, digest: buildDigest(events, knowledge, nameOf, since) }
  }

  logOutcome(input: {
    projectId?: string | null
    type: KnowledgeType
    title: string
    detail?: string
    status?: string
    branch?: string | null
  }): { ok: boolean; entry?: KnowledgeEntry; message?: string } {
    if (!this.knowledge) return { ok: false, message: 'Knowledge base unavailable.' }
    if (!input.title.trim()) return { ok: false, message: 'logOutcome: title is required' }
    return { ok: true, entry: this.knowledge.log(input) }
  }

  updateOutcome(
    id: string,
    patch: { status?: string; detail?: string; title?: string }
  ): { ok: boolean; entry?: KnowledgeEntry; message?: string } {
    if (!this.knowledge) return { ok: false, message: 'Knowledge base unavailable.' }
    const entry = this.knowledge.update(id, patch)
    return entry ? { ok: true, entry } : { ok: false, message: `updateOutcome: unknown entry ${id}` }
  }

  searchKnowledge(query: string, projectId?: string | null): KnowledgeEntry[] {
    return this.knowledge ? this.knowledge.search(query, projectId) : []
  }

  listKnowledge(options: { projectId?: string | null; type?: KnowledgeType; status?: string } = {}): KnowledgeEntry[] {
    return this.knowledge ? this.knowledge.list(options) : []
  }

  /** List the user's agent-created artifacts (read-only) — for the list_artifacts MCP tool. */
  listArtifacts(): { ok: boolean; message?: string; dir?: string | null; files?: ArtifactFile[] } {
    if (!this.artifacts) return { ok: false, message: 'Artifacts unavailable (no artifacts directory wired).' }
    const { dir, files } = this.artifacts.list()
    return { ok: true, dir, files }
  }

  /** Open one artifact in the Vibechemy viewer for the user — the open_artifact MCP tool.
   *  Resolves by name (from list_artifacts) or full path, then asks the renderer to surface it. */
  openArtifact(nameOrPath: string): { ok: boolean; message?: string; path?: string } {
    if (!this.artifacts) return { ok: false, message: 'Artifacts unavailable (no artifacts directory wired).' }
    const match = resolveArtifact(this.artifacts.list().files, nameOrPath)
    if (!match) return { ok: false, message: `No artifact matching "${nameOrPath}" — use list_artifacts for names.` }
    this.notifyOpenArtifact?.(match.path)
    return { ok: true, path: match.path }
  }

  getStandards(projectId?: string | null): {
    ok: boolean
    standards: StandardEntry[]
    rendered: string
    message?: string
  } {
    if (!this.standards) return { ok: false, standards: [], rendered: '', message: 'Standards layer unavailable.' }
    return {
      ok: true,
      standards: this.standards.listActive(projectId),
      rendered: this.standards.renderForProject(projectId)
    }
  }

  logStandard(input: {
    projectId?: string | null
    category: StandardCategory
    rule: string
    detail?: string | null
    sort?: number
  }): { ok: boolean; entry?: StandardEntry; message?: string } {
    if (!this.standards) return { ok: false, message: 'Standards layer unavailable.' }
    if (!input.rule.trim()) return { ok: false, message: 'logStandard: rule is required' }
    return { ok: true, entry: this.standards.log(input) }
  }

  updateStandard(
    id: string,
    patch: {
      rule?: string
      detail?: string | null
      category?: StandardCategory
      status?: 'active' | 'retired'
      sort?: number
    }
  ): { ok: boolean; entry?: StandardEntry; message?: string } {
    if (!this.standards) return { ok: false, message: 'Standards layer unavailable.' }
    const entry = this.standards.update(id, patch)
    return entry ? { ok: true, entry } : { ok: false, message: `updateStandard: unknown entry ${id}` }
  }

  async listWorkers(projectId?: string | null): Promise<WorkerInfo[]> {
    return (await this.sessions.liveListWithInputState())
      .filter((r) => projectId === undefined || (r.projectId ?? null) === (projectId ?? null))
      .map((r) => ({
        workerId: r.id,
        preset: r.presetId,
        branch: r.branch ?? null,
        status: r.status,
        isolated: !!r.branch,
        cwd: r.cwd,
        accountProfileId: r.accountProfileId ?? null,
        claudeSessionId: r.claudeSessionId ?? null,
        tmuxName: r.tmuxName,
        task: r.task ?? null,
        taskState: r.taskState ?? null,
        owner: r.owner ?? null,
        inputState: r.input?.state ?? null,
        waitingFor: r.input?.waitingFor ?? null,
        lastActivityAt: r.input ? (r.input.lastActivityAt ?? null) : new Date(r.lastSeenAt).toISOString(),
        paneName: r.input?.paneName ?? null
      }))
  }

  async switchAccount(
    workerId: string,
    profileId: string | null,
    interruptConfirmed = false
  ): ReturnType<SessionManager['switchAccount']> {
    // Every switch (pane button, pane menu, the switch_account tool) arrives here. On Windows it is refused before
    // the pane is touched: the relaunch in place has not been proven on the session host yet.
    if (this.platform === 'win32') return { ok: false, message: CLAUDE_SWITCH_WINDOWS_REFUSAL }
    const result = await this.sessions.switchAccount(workerId, profileId, interruptConfirmed)
    this.notifyChanged() // also refresh a replacement that failed at startup
    return result
  }

  async spawnWorker(opts: SpawnWorkerOptions): Promise<SpawnInfo> {
    // Resolve the preset forgivingly (exact, else unique fuzzy) so "claude" → "claude-opus" etc.;
    // throws a clear listing error for an unknown/ambiguous id. Canonical id is used from here on.
    const preset = this.sessions.resolvePreset(opts.presetId)
    const presetId = preset.id
    // Model override: rewrite the preset's argv for THIS spawn only (the chip is untouched).
    let argsOverride: string[] | undefined
    if (opts.model?.trim() || opts.effort?.trim()) {
      const applied = applyModelToArgs(preset.command, preset.args, opts.model, opts.effort)
      if (applied === null)
        throw new Error(
          `spawn_worker: preset ${presetId} (command "${preset.command}") does not support a model override — omit model/effort or pick a claude/codex/opencode/grok preset`
        )
      argsOverride = applied
    }
    let projectId = opts.projectId ?? null
    let project = projectId ? this.projects.getProject(projectId) : undefined
    const rawCwd = opts.cwd ?? project?.rootPath
    if (!rawCwd) throw new Error('spawn_worker: provide a cwd or a projectId')
    const cwd = expandTilde(rawCwd, homedir())
    if (!existsSync(cwd)) throw new Error(`spawn_worker: folder does not exist: ${cwd}`)
    // If only a cwd was given, associate it with a registered project when it is that project's
    // folder (findProjectByFolder: the same real folder in any spelling, as register_project decides)
    // — so the worker shows up under that project in the UI (not Scratch). After the existence check,
    // so a missing cwd never pays a realpath on every stored row.
    if (!project && opts.cwd) {
      project = findProjectByFolder(this.projects.listProjects(), cwd)
      if (project) projectId = project.id
    }

    let rec: Awaited<ReturnType<SessionManager['spawn']>>
    try {
      rec = await this.sessions.spawn(presetId, cwd, projectId, {
        isolate: !!opts.isolate,
        callsign: opts.callsign,
        projectName: project?.name,
        owner: opts.owner ?? null,
        task: opts.task ?? null,
        argsOverride,
        contextScopes: opts.contextScopes,
        sandbox: opts.sandbox
      })
    } catch (error) {
      // Raw tmux text ("fork failed: Device not configured") kept verbatim, then explained: that
      // text is a full pty table, and orchestrators kept misreading it as memory pressure.
      throw await this.explainSpawnError(error)
    }
    this.notifyChanged() // make the new pane appear in the UI immediately
    this.recordEvent({ kind: 'worker_added', workerId: rec.id, preset: presetId })

    if (opts.task && opts.task.trim()) {
      const sent = await this.sessions.sendOpeningPrompt(rec.tmuxName, opts.task.trim())
      if (sent.delivery !== 'submitted' && sent.delivery !== 'enter-sent') {
        await this.sessions.markExitedIfGone(rec.id).catch(() => {})
        this.notifyChanged()
        throw await this.explainSpawnError(
          new Error(
            `Worker ${rec.id} started, but first-task delivery failed: ${sent.delivery}` +
              ('waitingFor' in sent && sent.waitingFor ? `\nWaiting for: ${sent.waitingFor}` : '') +
              ('composer' in sent ? `\nComposer: ${sent.composer}` : '') +
              ('error' in sent ? `\n${sent.error}` : '') +
              (rec.folderTrust ? `\nFolder trust ${rec.folderTrust}` : '')
          )
        )
      }
    }

    return {
      workerId: rec.id,
      branch: rec.branch ?? null,
      cwd: rec.cwd,
      tmuxName: rec.tmuxName,
      sandbox: rec.sandbox,
      headroom: await this.headroom(),
      ...(rec.folderTrust ? { folderTrust: rec.folderTrust } : {})
    }
  }

  /** Machine headroom (shared 5 s-cached probe); null when unprobeable — never throws. */
  async headroom(): Promise<Headroom | null> {
    try {
      return await this.sessions.headroom()
    } catch {
      return null
    }
  }

  /** A spawn failure with its raw text first, then the classified meaning and current headroom. */
  private async explainSpawnError(error: unknown): Promise<Error> {
    if (error instanceof FileEnvError) return error
    const raw = (error instanceof Error ? error.message : String(error)).trim()
    const headroom = await this.headroom()
    const d = diagnoseFailure(raw, headroom)
    if (keepsOwnWords(d.kind)) return new Error(d.message)
    return new Error(`${raw}\n-> ${d.message} [${formatHeadroom(headroom)}]`)
  }

  /**
   * Paste into a RUNNING worker and verify composer delivery. Dialog answers use answerDialog.
   */
  async sendToWorker(workerId: string, text: string): Promise<SendResult> {
    const w = this.sessions.get(workerId)
    if (!w) return { ok: false, message: `unknown worker: ${workerId}` }
    if (w.status !== 'running' && w.status !== 'detached')
      return {
        ok: false,
        message: `worker ${workerId} is not running (status: ${w.status})`
      }
    try {
      const input = await this.sessions.paneInputState(workerId)
      if (input?.state === 'waiting')
        return {
          ok: false,
          delivery: 'blocked-dialog',
          waitingFor: input.waitingFor,
          message: `worker ${workerId} is waiting for an answer: ${input.waitingFor || 'dialog open'}. Use answer_dialog with one named key.`
        }
      const result = await sendKeys(w.tmuxName, text ?? '')
      if (result.delivery === 'submitted' || result.delivery === 'enter-sent')
        return { ok: true, delivery: result.delivery }
      if (result.delivery === 'blocked-dialog')
        return {
          ok: false,
          ...result,
          message: `worker ${workerId} is waiting for an answer: ${result.waitingFor || 'dialog open'}. Use answer_dialog with one named key.`
        }
      if (result.delivery === 'staged' || result.delivery === 'not-staged')
        return {
          ok: false,
          delivery: result.delivery,
          composer: result.composer,
          message: `worker ${workerId} prompt ${result.delivery === 'staged' ? 'remains in the composer' : 'was not observed in the composer'}`
        }
      if (result.delivery === 'send-failed')
        return {
          ok: false,
          delivery: result.delivery,
          message: `worker ${workerId} tmux send failed: ${result.error}`
        }
      return {
        ok: false,
        delivery: result.delivery,
        message: `worker ${workerId} pane disappeared during send`
      }
    } catch (err) {
      return {
        ok: false,
        message: `worker ${workerId} send could not be attempted: ${err instanceof Error ? err.message : String(err)}`
      }
    }
  }

  async answerDialog(
    workerId: string,
    key: string
  ): Promise<{ ok: true; pane: string } | { ok: false; message: string }> {
    if (!isDialogKey(key)) return { ok: false, message: `answer_dialog: unsupported key: ${key}` }
    const worker = this.sessions.get(workerId)
    if (!worker) return { ok: false, message: `unknown worker: ${workerId}` }
    if (worker.status !== 'running' && worker.status !== 'detached')
      return { ok: false, message: `worker ${workerId} is not running (status: ${worker.status})` }
    try {
      if (!(await isPaneLive(worker.tmuxName))) return { ok: false, message: `worker ${workerId} pane is gone` }
      await cancelCopyMode(worker.tmuxName)
      await sendKey(worker.tmuxName, key)
      await new Promise<void>((resolve) => setTimeout(resolve, 400))
      const pane = (await capturePane(worker.tmuxName, 12)).trimEnd().split(/\r?\n/).slice(-12).join('\n')
      return { ok: true, pane }
    } catch (error) {
      return { ok: false, message: `worker ${workerId} dialog answer failed: ${String(error)}` }
    }
  }


  setTask(workerId: string, options: { task?: string; state?: TaskState }): { ok: boolean; message?: string } {
    const worker = this.sessions.get(workerId)
    if (!worker) return { ok: false, message: `unknown worker: ${workerId}` }
    const patch: { task?: string; taskState?: TaskState } = {}
    if (options.task !== undefined) patch.task = options.task
    if (options.state !== undefined) patch.taskState = options.state
    if (!this.sessions.setMeta(workerId, patch)) return { ok: false, message: `worker has already ended: ${workerId}` }
    if (options.state === 'needs_review' || options.state === 'done') {
      this.recordEvent({
        kind: 'worker_state',
        workerId,
        state: options.state,
        branch: worker.branch ?? null,
        owner: worker.owner ?? null
      })
    }
    return { ok: true }
  }

  getDiff(workerId: string): Promise<DiffResult> {
    return this.mergeSvc.diff(workerId)
  }

  runCheck(workerId: string): Promise<PrecheckResult> {
    const worker = this.sessions.get(workerId)
    if (!worker) {
      return Promise.resolve({ configured: true, exitCode: 1, output: `unknown worker: ${workerId}` })
    }
    const workspaceRoot = worker.originRoot ?? this.projects.getProject(worker.projectId ?? '')?.rootPath ?? worker.cwd
    return runWorkspacePrecheck(worker.cwd, workspaceRoot)
  }

  async readOutput(workerId: string, lines = 200): Promise<{ ok: boolean; output: string; message?: string }> {
    const worker = this.sessions.get(workerId)
    if (!worker) return { ok: false, output: '', message: `unknown worker: ${workerId}` }
    return { ok: true, output: await capturePane(worker.tmuxName, lines) }
  }

  async mergeWorker(workerId: string): Promise<MergeResult> {
    const preset = this.sessions.get(workerId)?.presetId ?? 'unknown'
    const result = await this.mergeSvc.merge(workerId)
    if (result.ok) {
      this.notifyExit(workerId)
      this.recordEvent({ kind: 'worker_removed', workerId, preset })
    }
    return result
  }

  async listLeftovers(
    projectId?: string | null
  ): Promise<Array<{ workerId: string; preset: string; branch: string | null; dirty: boolean }>> {
    const rows = this.sessions
      .listLeftovers()
      .filter((record) => projectId === undefined || (record.projectId ?? null) === (projectId ?? null))
    return Promise.all(
      rows.map(async (record) => ({
        workerId: record.id,
        preset: record.presetId,
        branch: record.branch ?? null,
        dirty: await isWorktreeDirty(record.cwd).catch(() => false)
      }))
    )
  }

  async discardWorker(workerId: string): Promise<{ ok: boolean; message?: string }> {
    const worker = this.sessions.get(workerId)
    if (!worker) throw new Error(`discard_worker: unknown worker: ${workerId}`)
    if (
      worker.branch &&
      worker.cwd &&
      existsSync(worker.cwd) &&
      (await isWorktreeDirty(worker.cwd).catch(() => false))
    ) {
      throw new Error(`discard_worker: "${worker.branch}" has uncommitted changes`)
    }
    const result = await this.mergeSvc.discard(workerId)
    if (result.ok) {
      this.notifyExit(workerId)
      this.recordEvent({ kind: 'worker_removed', workerId, preset: worker.presetId })
    }
    return result
  }
}
