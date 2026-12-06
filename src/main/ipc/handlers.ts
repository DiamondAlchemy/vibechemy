import { LoginRosterCache } from '@shared/sessions/loginRoster'
import { loginKey, loginVerificationState } from '@shared/sessions/sharedLogins'
import { execFile } from 'node:child_process'
import {
  ClaudeProfilePurgeError,
  claudeProfileSignIn,
  profileLaunchEnv,
  purgeClaudeProfile,
  readClaudeProfileEmail
} from '../presets/claudeProfileConfig'
import { ClaudeAccountRemovalRefused } from '@shared/agents/claudeProfileFailure'
import { sameAccountLabels } from '@shared/agents/profileIdentity'
import { CLAUDE_KEYCHAIN_OPT_IN_KEY, profileKeychainService } from '../usage/adapters/claude'
import { createClaudeProfileStatusReader } from '../agents/ClaudeProfileStatus'
import { probeHeadroom } from '../sessions/headroom'
import { diagnoseFailure } from '@shared/sessions/spawnFailure'
import { expandTilde, resolveProjectFolder } from '../projects/projectFolder'
import { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, shell } from 'electron'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import packageJson from '../../../package.json'
import { IPC, type AttachReply, type SessionViewerFailedMsg } from '@shared/ipc'
import { CUSTOM_AGENTS_KEY, parseCustomAgents, presetsFromCustomAgents } from '@shared/agents/custom'
import { EFFORT_SETTING_PREFIX, MODEL_SETTING_PREFIX } from '@shared/agents/models'
import { OPENCODE_MODELS_KEY, parseOpencodeModels, presetsFromModels } from '@shared/agents/opencode'
import { PROFILES_KEY, isAccountListValue, parseAgentProfiles, removedProfileIds } from '@shared/agents/profiles'
import {
  LEGACY_PERSONAL_AGENT_IDS,
  PA_KEYS,
  PERSONAL_AGENT_PRESET_ID,
  buildPaOversightBriefing,
  parsePersonalAgent
} from '@shared/agents/personalAgent'
import { AgentSetupService } from '../agents/AgentSetupService'
import { installUpdateNow } from '../updates/updater'
import { startOfDay } from '../activity/digest'
import type { ActivityLog } from '../activity/ActivityLog'
import type { ControlPlane } from '../control/ControlPlane'
import type { MergeService } from '../git/MergeService'
import type { WorktreeService } from '../git/WorktreeService'
import type { PresetRegistry } from '../presets/PresetRegistry'
import type { ProjectStore } from '../projects/ProjectStore'
import type { PtyBridge } from '../sessions/PtyBridge'
import type { SessionManager } from '../sessions/SessionManager'
import { capturePane, hasSession, sendKeys, sendKeysNoEnter, cancelCopyMode } from '../sessions/backend'
import type { SettingsStore } from '../settings/SettingsStore'
import type { UsageService } from '../usage/UsageService'
import type { AsrProvider } from '../voice/AsrProvider'
import { type ArtifactsService, ARTIFACTS_DIR_KEY } from '../artifacts/ArtifactsService'
import type { ShareService } from '../artifacts/ShareService'
import { planPinDeliveries } from '../pin/delivery'
import { normalizePin, pinProjectId } from '@shared/pin'

function expandHome(path: string): string {
  return resolve(expandTilde(path.trim(), homedir()))
}

// Self-contained (login-shell probes only) — no reason to thread through IpcDeps.

export interface IpcDeps {
  claudeLoginRoster?: LoginRosterCache
  claudeIdentity?: (
    profileId: string | null,
    after?: number,
    unverified?: boolean
  ) => { email: string | null; verifying: boolean; unverified?: boolean; refreshPending?: boolean }
  claudeAccount: () => string | null
  profileBase: string
  platform?: NodeJS.Platform
  presets: PresetRegistry
  projects: ProjectStore
  sessions: SessionManager
  pty: PtyBridge
  merge: MergeService
  worktrees: WorktreeService
  activity: ActivityLog
  settings: SettingsStore
  usage: UsageService
  voice: AsrProvider
  artifacts: ArtifactsService
  shares: ShareService
  control: ControlPlane
  notifyExit: (id: string) => void
  notifyProjects: () => void
  notifySessions: () => void
  notifyPresets: () => void
  reloadProfiles: () => void
  reloadPersonalAgent: () => void
}

export function registerIpc({
  presets,
  projects,
  sessions,
  pty,
  claudeLoginRoster,
  claudeIdentity,
  claudeAccount,
  profileBase,
  platform = process.platform,
  merge,
  worktrees,
  activity,
  settings,
  usage,
  voice,
  artifacts,
  shares,
  control,
  notifyExit,
  notifyProjects,
  notifySessions,
  notifyPresets,
  reloadProfiles,
  reloadPersonalAgent
}: IpcDeps): void {
  const accountRoster = claudeLoginRoster ?? new LoginRosterCache(() => sessions.list())
  const identityFor = (id: string | null): ReturnType<NonNullable<IpcDeps['claudeIdentity']>> | undefined => {
    const state = loginVerificationState(accountRoster.get().rows, id)
    return claudeIdentity?.(id, state.after, state.unverified)
  }
  const profileStatusReader = createClaudeProfileStatusReader(execFile)
  const agentSetup = new AgentSetupService(() => presets.list())
  ipcMain.handle(
    IPC.sessionSpawn,
    async (
      _event,
      {
        presetId,
        projectId,
        isolate,
        cwd
      }: { presetId: string; projectId: string | null; isolate?: boolean; cwd?: string }
    ) => {
      const project = projectId ? projects.getProject(projectId) : undefined
      const root = cwd ? expandHome(cwd) : (project?.rootPath ?? homedir())
      if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`Folder not found: ${root}`)
      const record = await sessions.spawn(presetId, root, projectId, {
        isolate: !!isolate,
        projectName: project?.name
      })
      notifySessions()
      return record
    }
  )

  ipcMain.handle(IPC.sessionList, async (_event, projectId: string | null) =>
    (await sessions.liveList()).filter((session) => (session.projectId ?? null) === (projectId ?? null))
  )
  ipcMain.handle(IPC.sessionListAll, () => sessions.liveList())
  ipcMain.handle(IPC.sessionKill, async (_event, id: string) => {
    await sessions.kill(id)
    pty.detach(id)
    notifyExit(id)
  })
  ipcMain.handle(IPC.sessionRevive, async (_event, id: string) => {
    const row = sessions.rowById(id)
    const fallback = row?.projectId ? projects.getProject(row.projectId)?.rootPath : undefined
    const result = await sessions.revive(id, fallback)
    if (result.ok) notifySessions()
    return result
  })
  ipcMain.handle(IPC.orchestratorsClosed, () => sessions.listClosedOrchestrators())
  ipcMain.handle(IPC.orchestratorReopen, async (_event, id: string) => {
    const result = await sessions.reopen(id)
    if (result.ok) notifySessions()
    return result
  })
  ipcMain.handle(IPC.orchestratorReopenDismiss, (_event, id: string) => sessions.dismissClosedOrchestrator(id))
  ipcMain.handle(
    IPC.sessionRename,
    (_event, { id, title, callsign }: { id: string; title?: string; callsign?: string }) => {
      const result = sessions.rename(id, { title, callsign })
      if (result.ok) notifySessions()
      return result
    }
  )

  // Sign in to an account profile: spawn a BARE CLI (argsOverride:[] → no product MCP/briefing) in the
  // profile's isolated config and creds. SessionManager prepares both env values through one seam.
  ipcMain.handle(IPC.profileSignIn, async (_e, { id, projectId }: { id: string; projectId: string | null }) => {
    try {
      if (!parseAgentProfiles(settings.get(PROFILES_KEY)).some((p) => p.id === id && p.agentId === 'claude'))
        return { ok: false, message: 'Unknown Claude profile' }
      // A plain `claude` WORKER pane (visible in the grid, unlike an orchestrator preset), in the
      // operator's active project, with this profile's isolated identity and credentials. `claude` in
      // an empty store prompts OAuth and the token lands there. cwd = the project root or home.
      const project = projectId ? projects.getProject(projectId) : undefined
      const cwd = project?.rootPath ?? homedir()
      const rec = await sessions.spawn('claude-opus', cwd, projectId ?? null, {
        argsOverride: [],
        claudeProfileId: id,
        openingPrompt: ''
      })
      notifySessions()
      return { ok: true, sessionId: rec.id }
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })
  ipcMain.handle(IPC.profileRefreshIdentity, async (_e, id: string | null) => {
    if (
      id !== null &&
      !parseAgentProfiles(settings.get(PROFILES_KEY)).some((p) => p.id === id && p.agentId === 'claude')
    )
      return { ok: false, message: 'Unknown Claude profile' }
    const refresh = await sessions.requestClaudeIdentityRefresh(id)
    return refresh.unverified
      ? { ok: false, message: 'Identity is unverified. Refresh will be retried on the next launch.' }
      : { ok: true, message: 'Identity refresh requested. It takes effect on this login’s next launch.' }
  })

  ipcMain.handle(IPC.profileStatus, async () => {
    const profiles = parseAgentProfiles(settings.get(PROFILES_KEY)).filter((p) => p.agentId === 'claude')
    const includeTier = settings.get(CLAUDE_KEYCHAIN_OPT_IN_KEY) === 'on'
    const counts = accountRoster.get().counts
    const rows = await Promise.all(
      profiles.map(async (p) => {
        const service = profileKeychainService(join(profileBase, 'profiles', p.id))
        // Windows has no Keychain: the sign-in is a file, checked for existence only. The plan tier would need
        // the token's value, so Windows shows none.
        const status =
          platform === 'win32'
            ? { state: claudeProfileSignIn(profileBase, p.id, platform), subscriptionType: null }
            : await profileStatusReader
                .read(service, includeTier)
                .catch(() => ({ state: 'unknown' as const, subscriptionType: null }))
        return {
          id: p.id,
          label: p.label,
          livePaneCount: counts[p.id] ?? 0,
          ...status,
          email:
            status.state === 'signed-out'
              ? null
              : (identityFor(p.id)?.email ?? (claudeIdentity ? null : readClaudeProfileEmail(profileBase, p.id))),
          verifying: identityFor(p.id)?.verifying ?? false,
          unverified: identityFor(p.id)?.unverified ?? false,
          refreshPending: identityFor(p.id)?.refreshPending ?? false
        }
      })
    )
    const identities = [
      {
        id: '@default',
        label: 'Default Claude login',
        email: claudeIdentity ? (identityFor(null)?.email ?? null) : claudeAccount(),
        refreshPending: identityFor(null)?.refreshPending,
        unverified: identityFor(null)?.unverified
      },
      ...rows
    ]
    return [
      ...rows.map((row) => ({ ...row, sameAccountAs: sameAccountLabels(row.id, identities) })),
      {
        id: '@default',
        email: identityFor(null)?.email ?? (claudeIdentity ? null : claudeAccount()),
        verifying: identityFor(null)?.verifying ?? false,
        unverified: identityFor(null)?.unverified ?? false,
        refreshPending: identityFor(null)?.refreshPending ?? false,
        state: 'unknown',
        subscriptionType: null,
        livePaneCount: counts['@default'] ?? 0,
        sameAccountAs: sameAccountLabels('@default', identities)
      }
    ]
  })

  // Current default-credential Claude login: identity only —
  // the renderer compares it to each pane's spawn-captured identity to paint the amber
  // "login changed" state. Token material never crosses IPC.
  ipcMain.handle(IPC.accountClaude, async (_e, sessionId?: string) => {
    if (!sessionId) return { email: claudeAccount() }
    const row = sessions.rowById(sessionId)
    if (!row) return { email: null }
    const key = loginKey(row)
    const profiles = parseAgentProfiles(settings.get(PROFILES_KEY))
    const label = key === '@default' ? 'Default login' : `${profiles.find((p) => p.id === key)?.label ?? key} login`
    const livePaneCount = accountRoster.get().counts[key] ?? 0
    const email = row.accountProfileId
      ? readClaudeProfileEmail(profileBase, row.accountProfileId)
      : row.presetId.startsWith('profile-')
        ? null
        : claudeAccount()
    const identity =
      !row.accountProfileId && row.presetId.startsWith('profile-')
        ? undefined
        : claudeIdentity?.(row.accountProfileId ?? null, row.accountVerifiedAfter ?? 0, !!row.accountIdentityUnverified)
    return {
      email: identity?.email ?? (identity ? null : email),
      verifying: identity?.verifying ?? false,
      unverified: identity?.unverified ?? false,
      refreshPending: identity?.refreshPending ?? false,
      label,
      livePaneCount
    }
  })

  ipcMain.handle(IPC.profileSwitch, async (e, { sessionId, profileId }: { sessionId: string; profileId: string | null }) => {
    try {
      let result = await control.switchAccount(sessionId, profileId)
      if (result.requiresConfirmation) {
        const win = BrowserWindow.fromWebContents(e.sender)
        const options: Electron.MessageBoxOptions = {
          type: 'warning',
          message: 'Switch this pane’s account?',
          detail: result.message,
          buttons: ['Cancel', 'Interrupt and switch'],
          defaultId: 0,
          cancelId: 0
        }
        const decision = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options)
        if (decision.response !== 1) return { ok: false, message: 'Switch cancelled' }
        result = await control.switchAccount(sessionId, profileId, true)
      }
      notifySessions()
      return result
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) }
    }
  })


  ipcMain.on(IPC.paneContextMenu, (event, selection: string) => {
    const menu = Menu.buildFromTemplate([
      { label: 'Copy', enabled: !!selection, click: () => clipboard.writeText(selection) },
      { label: 'Paste', click: () => event.sender.paste() }
    ])
    menu.popup({ window: BrowserWindow.fromWebContents(event.sender) ?? undefined })
  })
  // Exit tmux copy-mode on a pane when it receives the focusing click. A primary-screen pane
  // (Codex, shells) enters copy-mode on a wheel-scroll; the focus-click swallow means a click never
  // reaches tmux to cancel it, so paste/typing stays trapped in copy-mode. Fire-and-forget; cancel
  // is a harmless no-op when the pane isn't in a mode.
  ipcMain.on(IPC.paneCancelCopyMode, (_event, id: string) => {
    const s = sessions.get(id)
    if (s) void cancelCopyMode(s.tmuxName)
  })
  ipcMain.handle(IPC.paneType, async (_event, { id, text, submit }: { id: string; text: string; submit: boolean }) => {
    const row = sessions.rowById(id)
    if (!row) return { ok: false, message: 'unknown session' }
    if (row.status !== 'running' && row.status !== 'detached') {
      return { ok: false, message: `that pane has exited (${row.status})` }
    }
    if (!(await hasSession(row.tmuxName).catch(() => false))) {
      await sessions.markExitedIfGone(id).catch(() => {})
      return { ok: false, message: 'that pane is gone — its terminal has ended' }
    }
    try {
      if (submit) return await control.sendToWorker(id, text)
      await sendKeysNoEnter(row.tmuxName, text)
      return { ok: true }
    } catch (error) {
      return { ok: false, message: (error as Error).message }
    }
  })

  const diagnoseAttach = async (reason: string): Promise<Extract<AttachReply, { ok: false }>> => {
    const headroom = await probeHeadroom().catch(() => null)
    const d = diagnoseFailure(reason, headroom)
    return { ok: false, kind: d.kind, message: d.message, reason, headroom }
  }
  // Self-heal failures have no pending request to answer; push them to the window that attached.
  let viewerFailureSink: Electron.WebContents | null = null
  pty.onViewerFailed = (sessionId, failure, viewerId) => {
    console.warn(`[pty attach] self-heal failed for ${sessionId}: ${failure.reason}`)
    void diagnoseAttach(failure.reason).then((reply) => {
      const sink = viewerFailureSink
      if (!sink || sink.isDestroyed()) return
      const msg: SessionViewerFailedMsg = { ...reply, sessionId, viewerId }
      sink.send(IPC.sessionViewerFailed, msg)
    })
  }
  ipcMain.handle(
    IPC.sessionAttach,
    async (
      e,
      { id, cols, rows, viewerId }: { id: string; cols: number; rows: number; viewerId: string }
    ): Promise<AttachReply> => {
      viewerFailureSink = e.sender
      const rec = sessions.list().find((s) => s.id === id)
      if (!rec) {
        return {
          ok: false,
          kind: 'unknown',
          message: 'that session is no longer live',
          reason: 'unknown session',
          headroom: null
        }
      }
      const r = pty.attach(rec.id, rec.tmuxName, cols, rows, viewerId)
      if (r.ok) return r
      console.warn(`[pty attach] ${id}: ${r.reason}`)
      return diagnoseAttach(r.reason)
    }
  )

  ipcMain.handle(IPC.sessionDetach, async (_event, id: string) => pty.detach(id))
  ipcMain.on(IPC.sessionWrite, (_event, { id, data }: { id: string; data: string }) => pty.write(id, data))
  ipcMain.on(IPC.sessionResize, (_event, { id, cols, rows }: { id: string; cols: number; rows: number }) =>
    pty.resize(id, cols, rows)
  )

  ipcMain.handle(IPC.sessionDiff, (_event, id: string) => merge.diff(id))
  ipcMain.handle(IPC.sessionPrecheck, (_event, id: string) => control.runCheck(id))
  ipcMain.handle(IPC.sessionMerge, async (_event, id: string) => {
    const result = await merge.merge(id)
    if (result.ok) notifyExit(id)
    return result
  })
  ipcMain.handle(IPC.sessionDiscard, async (_event, id: string) => {
    const result = await merge.discard(id)
    if (result.ok) notifyExit(id)
    return result
  })
  ipcMain.handle(IPC.worktreeLeftovers, (_event, projectId: string | null) =>
    sessions.listLeftovers().filter((session) => (session.projectId ?? null) === (projectId ?? null))
  )
  ipcMain.handle(IPC.worktreesList, () => worktrees.list())
  ipcMain.handle(IPC.worktreesRemove, (_event, { path, force }: { path: string; force?: boolean }) =>
    worktrees.remove(path, { force })
  )

  ipcMain.handle(IPC.handoffToPersonalAgent, async (_event, projectId: string | null) => {
    try {
      const config = parsePersonalAgent((key) => settings.get(key))
      if (!config) return { ok: false, sessionId: null, summoned: false, message: 'no personal agent configured' }
      const briefing = buildPaOversightBriefing(config.label)
      const candidates = sessions
        .list()
        .filter(
          (session) =>
            LEGACY_PERSONAL_AGENT_IDS.includes(session.presetId) && (session.projectId ?? null) === (projectId ?? null)
        )
      for (const candidate of candidates) {
        if (await hasSession(candidate.tmuxName).catch(() => false)) {
          const delivery = await control.sendToWorker(candidate.id, briefing)
          if (!delivery.ok) return { ok: false, sessionId: candidate.id, summoned: false, message: delivery.message }
          return { ok: true, sessionId: candidate.id, summoned: false }
        }
      }
      const project = projectId ? projects.getProject(projectId) : undefined
      const record = await sessions.spawn(PERSONAL_AGENT_PRESET_ID, project?.rootPath ?? homedir(), projectId, {
        openingPrompt: briefing,
        projectName: project?.name
      })
      notifySessions()
      return { ok: true, sessionId: record.id, summoned: true }
    } catch (error) {
      return { ok: false, sessionId: null, summoned: false, message: (error as Error).message }
    }
  })

  ipcMain.handle(IPC.activityFeed, () => activity.since(startOfDay()))
  ipcMain.handle(IPC.agentsStatus, () => agentSetup.probeAll())
  ipcMain.handle(IPC.paneHistory, async (_event, id: string) => {
    const session = sessions.get(id)
    return session ? capturePane(session.tmuxName, 5000).catch(() => '') : ''
  })
  ipcMain.handle(IPC.appVersion, () => {
    const version = app.getVersion()
    // Direct-file dev launches identify as the Electron binary; packaged builds already carry
    // the package version in app metadata.
    return !app.isPackaged && version === process.versions.electron ? packageJson.version : version
  })
  ipcMain.handle(IPC.usageReport, () => usage.report())
  ipcMain.handle(IPC.updatesInstall, () => installUpdateNow())
  ipcMain.handle(IPC.voiceStatus, () => voice.status())
  ipcMain.handle(IPC.voiceTranscribe, (_event, wav: ArrayBuffer) => voice.transcribe(Buffer.from(wav)))
  ipcMain.handle(IPC.settingsGet, (_event, key: string) => settings.get(key))
  /** Windows: an account's sign-in is a file in its own folder, and an account off the roster cannot be removed again.
   *  So the folder is checked and deleted BEFORE the roster is saved; a refusal leaves the roster as it was and says
   *  why, by the account's label and id, an entry relative to its folder and an error code. */
  const removeWindowsAccounts = (prevRaw: string | null, nextRaw: string): void => {
    // The same reading of "removed" as on the Mac: a row still in the written list keeps its account.
    const removed = removedProfileIds(prevRaw, nextRaw)
    if (removed.length === 0) return
    // One at a time, so a failure can never leave one account deleted and another half-deleted on the list.
    if (removed.length > 1) throw new ClaudeAccountRemovalRefused('Remove one account at a time. Nothing was changed.')
    const previous = parseAgentProfiles(prevRaw)
    const name = (id: string): string => {
      const label = previous.find((p) => p.id === id)?.label
      return label ? `${JSON.stringify(label)} (${id})` : JSON.stringify(id)
    }
    for (const id of removed) {
      // Panes running or detached, spawns still starting on this account, and failed starts that may still run.
      const { panes, unconfirmed } = sessions.accountInUse(id)
      if (unconfirmed > 0)
        throw new ClaudeAccountRemovalRefused(
          `Cannot remove the account ${name(id)} yet: a pane on this account may still be running; restart Vibechemy, then remove it. Nothing was changed.`
        )
      if (panes > 0)
        throw new ClaudeAccountRemovalRefused(
          `Cannot remove the account ${name(id)} yet: it has ${panes} pane${panes === 1 ? '' : 's'} running or ` +
            `starting. Close ${panes === 1 ? 'it' : 'them'} first. Nothing was changed.`
        )
    }
    for (const id of removed) {
      try {
        purgeClaudeProfile(profileBase, id, platform)
      } catch (err) {
        const entry = err instanceof ClaudeProfilePurgeError && err.entry !== '.' ? err.entry : 'its folder'
        const code =
          err instanceof ClaudeProfilePurgeError ? err.code : ((err as NodeJS.ErrnoException).code ?? 'ERROR')
        // A refusal by the purge's own checks says what is wrong; a file system error says which entry failed.
        const reason = err instanceof ClaudeProfilePurgeError ? err.reason : undefined
        // A refusal with a reason names the entry too when it is inside the account's folder.
        const where = entry === 'its folder' ? '' : `${entry}: `
        throw new ClaudeAccountRemovalRefused(
          `Could not remove the account ${name(id)}: ` +
            (reason ? `${where}${reason} (${code})` : `deleting ${entry} failed (${code})`) +
            '. Nothing was saved and the account stays on the list: ' +
            (reason ? 'fix that, then remove it again.' : 'close whatever uses it, then remove it again.')
        )
      }
    }
  }

  const writeSetting = (key: string, value: string): void => {
    // Capture the previous roster before writing so a removed Claude profile’s isolated credentials
    // and scoped Keychain entry can be purged. Reusing its ID must require a new sign-in.
    const prevProfiles = key === PROFILES_KEY ? settings.get(key) : null
    // An account list that is not a well-formed list is never saved, and purges nothing.
    if (key === PROFILES_KEY && !isAccountListValue(value))
      throw new ClaudeAccountRemovalRefused('The account list is not valid. Nothing was changed.')
    if (key === PROFILES_KEY && platform === 'win32') removeWindowsAccounts(prevProfiles, value)
    settings.set(key, value)
    if (key === ARTIFACTS_DIR_KEY) artifacts.retarget() // re-point the fs-watch at the new dir
    // A usage-setting change (e.g. enabling the Claude Keychain card) must show up on the NEXT
    // poll, not after the 60s cache expires — bust it so the enable click reflects immediately.
    if (key.startsWith('usage.')) usage.invalidate()
    if (key === OPENCODE_MODELS_KEY) {
      presets.replaceFamily('opencode-', presetsFromModels(parseOpencodeModels(value)))
      notifyPresets()
    }
    if (key === CUSTOM_AGENTS_KEY) {
      presets.replaceFamily('custom-', presetsFromCustomAgents(parseCustomAgents(value)))
      notifyPresets()
    }
    if (Object.values(PA_KEYS).some((settingKey) => settingKey === key)) {
      reloadPersonalAgent()
      notifyPresets()
    }
    if (key === PROFILES_KEY || key.startsWith(MODEL_SETTING_PREFIX) || key.startsWith(EFFORT_SETTING_PREFIX)) {
      reloadProfiles()
      notifyPresets()
      usage.invalidate()
    }
    // Windows purged before the save (removeWindowsAccounts).
    if (key === PROFILES_KEY && platform !== 'win32') {
      // Purge the credentials of any account REMOVED from the roster — scoped Keychain
      // OAuth entry + the isolated creds dir. Best-effort; a purge failure never blocks the write.
      for (const id of removedProfileIds(prevProfiles, value)) {
        try {
          const base = profileBase
          const dir = profileLaunchEnv(base, id).CLAUDE_SECURESTORAGE_CONFIG_DIR
          try {
            purgeClaudeProfile(base, id, platform)
          } finally {
            // The service hashes the lexical path, independent of filesystem custody. A refused
            // directory purge must not retain credentials for a profile removed from the roster.
            execFile(
              'security',
              ['delete-generic-password', '-s', profileKeychainService(dir)],
              { windowsHide: true },
              () => {}
            )
          }
        } catch (err) {
          console.warn('[claude-profile] Profile purge refused:', err instanceof Error ? err.message : 'unknown error')
        }
      }
    }
  }
  control.installSettingsWriter(writeSetting)
  ipcMain.handle(IPC.settingsSet, async (_event, { key, value }: { key: string; value: string }) => {
    const projectId = pinProjectId(key)
    const previousPin = projectId ? settings.get(key) : null
    const nextValue = projectId ? normalizePin(value) : value
    writeSetting(key, nextValue)

    if (projectId) {
      const deliveries = planPinDeliveries(sessions.list(), projectId, previousPin, nextValue)
      await Promise.all(deliveries.map((delivery) => sendKeys(delivery.tmuxName, delivery.text).catch(() => {})))
    }
  })

  ipcMain.handle(IPC.presetList, () => presets.list())
  ipcMain.handle(IPC.projectList, () => projects.listProjects())
  ipcMain.handle(IPC.projectCreate, (_event, { name, rootPath }: { name: string; rootPath: string }) => {
    const root = resolveProjectFolder(rootPath)
    const project = projects.createProject(name.trim(), root)
    notifyProjects()
    return project
  })
  ipcMain.handle(IPC.projectOpen, async (_event, id: string) => {
    await sessions.reconcile()
    return { sessions: sessions.list().filter((session) => session.projectId === id) }
  })
  ipcMain.handle(IPC.projectDelete, async (_event, id: string, options?: { force?: boolean }) => {
    await sessions.reconcile()
    const result = projects.deleteProject(id, options)
    notifyProjects()
    return result
  })
  ipcMain.handle(IPC.dialogPickFolder, async () => {
    const window = BrowserWindow.getFocusedWindow()
    const options = { properties: ['openDirectory', 'createDirectory'] } as Electron.OpenDialogOptions
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  ipcMain.handle(IPC.dialogPickImage, async () => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      defaultPath: homedir(),
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }]
    } as Electron.OpenDialogOptions
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    return result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0]
  })
  ipcMain.handle(IPC.artifactsList, () => artifacts.list())
  ipcMain.handle(IPC.artifactShare, async (_event, path: string) => {
    const m = shares.mint(path)
    if (!m.ok || !m.url) return m
    // QR generation belongs here so the renderer needs no encoder. Until an encoder dependency
    // is approved, the complete copyable URL still flows through the same response shape.
    return { ...m, filename: basename(path) }
  })
  ipcMain.handle(IPC.artifactShareRevoke, (_event, token: string) => shares.revoke(token))
  ipcMain.handle(IPC.artifactSharesActive, () => shares.active())
  ipcMain.handle(IPC.shellOpenPath, (_event, path: string) => shell.openPath(path))
}
