import { LoginRosterCache } from '@shared/sessions/loginRoster'
import { execFile as accountExecFile } from 'node:child_process'
import { createClaudeProfileStatusReader } from './agents/ClaudeProfileStatus'
import { CLAUDE_KEYCHAIN_SERVICE, profileKeychainService } from './usage/adapters/claude'
import { homedir } from 'node:os'
import { ClaudeLoginWatch } from './sessions/claudeAccount'
import { ClaudeIdentityService } from './sessions/ClaudeIdentityService'
import { claudeLoginConfigFile, claudeProfileSignIn, prepareClaudeProfile, trustClaudeFolder } from './presets/claudeProfileConfig'
import { app, BrowserWindow, dialog, Menu, Notification, screen, session, shell } from 'electron'
import { join } from 'node:path'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { IPC, type SessionExitEvent } from '@shared/ipc'
import { CUSTOM_AGENTS_KEY, parseCustomAgents, presetsFromCustomAgents } from '@shared/agents/custom'
import { codexModelArgs, effortSettingKey, modelSettingKey } from '@shared/agents/models'
import { OPENCODE_MODELS_KEY, parseOpencodeModels, presetsFromModels } from '@shared/agents/opencode'
import { PROFILES_KEY, parseAgentProfiles } from '@shared/agents/profiles'
import { PERSONAL_AGENT_PRESET_ID, parsePersonalAgent, personalAgentPreset } from '@shared/agents/personalAgent'
import type { Preset } from '@shared/types'
import { ActivityLog } from './activity/ActivityLog'
import { ArtifactsService, ARTIFACTS_DIR_KEY } from './artifacts/ArtifactsService'
import { ShareService } from './artifacts/ShareService'
import { createBootLogger } from './boot/bootLog'
import { wireSessionBackend } from './boot/sessionBackend'
import { buildAppMenuTemplate } from './boot/appMenu'
import { quitAndCloseAllPanes, type HostControl } from './boot/hostShutdown'
import { chooseHostRecovery, HostRecoveryQuit } from './boot/hostRecovery'
import { windowFrameOptions } from './boot/windowFrame'
import { acquireDevInstanceLock, devInstanceLockAddress, devInstanceRefusal } from './boot/devInstanceLock'
import { devPortRefusal, isLoopbackPortTaken } from './boot/devControlPort'
import { resolveInstance } from './boot/instancePlan'
import { allIdentities } from './boot/identity'
import { repairPath } from './boot/pathRepair'
import { ControlEventHub } from './control/ControlEventHub'
import { ControlPlane } from './control/ControlPlane'
import { ContextProvider } from './context/ContextProvider'
import { openDatabase } from './db/database'
import { EventBus } from './events/EventBus'
import { MergeService } from './git/MergeService'
import { WorktreeService } from './git/WorktreeService'
import { registerIpc } from './ipc/handlers'
import { initUpdater } from './updates/updater'
import { KnowledgeStore } from './knowledge/KnowledgeStore'
import { loadOrCreateToken, startMcpServer, type McpHandle } from './mcp/server'
import {
  codexOrchestratorPreset,
  fableOrchestratorPreset,
  grokOrchestratorPreset,
  opencodeOrchestratorPresets,
  orchestratorPreset,
  writeGrokOrchestratorHome,
  writeOpencodeOrchestratorConfig,
  writeOrchestratorConfig
} from './orchestrator/setup'
import { PresetRegistry } from './presets/PresetRegistry'
import { presetsFromProfiles } from './presets/profilePresets'
import { SEED_PRESETS } from './presets/seeds'
import { ProjectStore } from './projects/ProjectStore'
import { PtyBridge, type ViewerPtyFactory } from './sessions/PtyBridge'
import { SessionManager } from './sessions/SessionManager'
import { configureServer, hasTmux, setTmuxSocket, setSessionBackend } from './sessions/backend'
import { SettingsStore } from './settings/SettingsStore'
import { StandardsStore } from './standards/StandardsStore'
import { seedStandards } from './standards/seed'
import { UsageService } from './usage/UsageService'
import { AsrRouter } from './voice/AsrRouter'
import { ParakeetAsr } from './voice/ParakeetAsr'
import { VoiceService } from './voice/VoiceService'

app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')

let mainWindow: BrowserWindow | null = null

function createWindow(initialBounds?: Partial<Electron.Rectangle>): void {
  // Dev runs the stock Electron binary, whose Dock icon is Electron's default — set the real app
  // icon at runtime so an unpackaged instance is recognizable. Packaged builds carry build/icon.icns.
  if (!app.isPackaged && process.platform === 'darwin') {
    try {
      app.dock?.setIcon(icon)
    } catch {
      /* a missing/bad asset must never block window creation */
    }
  }
  mainWindow = new BrowserWindow({
    width: initialBounds?.width ?? 1280,
    height: initialBounds?.height ?? 820,
    x: initialBounds?.x,
    y: initialBounds?.y,
    minWidth: 940,
    minHeight: 620,
    show: false,
    ...windowFrameOptions(process.platform),
    backgroundColor: '#000000',
    ...(process.platform === 'linux' ? { icon } : {}),
    // (macOS dev gets the real icon via app.dock.setIcon below — packaged builds use build/icon.icns)
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      webviewTag: true,
      backgroundThrottling: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.webContents.setWindowOpenHandler((details) => {
    void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

const { identity, backend: backendKind } = resolveInstance(process.platform, app.isPackaged, process.env)
app.setPath('userData', join(app.getPath('appData'), identity.userDataDirName))
setTmuxSocket(identity.tmuxSocket)
repairPath()

const gotSingleInstanceLock = app.requestSingleInstanceLock()
app.on('second-instance', () => {
  if (!mainWindow) return
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.focus()
})

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) {
    app.quit()
    return
  }

  if (identity.isDev) {
    const devLock = await acquireDevInstanceLock({
      address: devInstanceLockAddress(process.platform),
      backend: backendKind
    })
    const refusal = !devLock.ok
      ? devInstanceRefusal(devLock, process.platform)
      : (await isLoopbackPortTaken(identity.mcpPort))
        ? devPortRefusal(identity.mcpPort, process.platform)
        : null
    if (refusal) {
      dialog.showErrorBox(refusal.title, refusal.message)
      app.quit()
      return
    }
  }
  // Must match electron-builder.yml appId for Windows taskbar/notification grouping.
  electronApp.setAppUserModelId('com.vibechemy.app')
  const bootLog = createBootLogger(join(app.getPath('userData'), 'boot.log'))
  bootLog({
    event: 'boot',
    version: app.getVersion(),
    packaged: app.isPackaged,
    exe: process.execPath,
    port: identity.mcpPort
  })

  let hostControl: HostControl | undefined
  let hostShutdownInFlight = false
  const handleQuitAndCloseAllPanes = async (): Promise<void> => {
    if (hostShutdownInFlight) return
    hostShutdownInFlight = true
    let keepLocked = false
    try {
      const result = await quitAndCloseAllPanes({
        control: hostControl,
        confirm: async (box) =>
          (await (mainWindow ? dialog.showMessageBox(mainWindow, box) : dialog.showMessageBox(box))).response,
        inform: async (box) => {
          await (mainWindow ? dialog.showMessageBox(mainWindow, box) : dialog.showMessageBox(box))
        },
        showError: (title, body) => dialog.showErrorBox(title, body),
        quit: () => app.quit()
      })
      keepLocked = result.outcome === 'quit'
    } finally {
      if (!keepLocked) hostShutdownInFlight = false
    }
  }

  // Install an app menu with the standard Edit roles so copy/cut/paste/select-all (and undo/redo)
  // are wired app-wide — including paste into the focused terminal's textarea and copy/paste in the
  // command bar + inputs. Without an explicit Edit menu these shortcuts aren't reliably bound.
  // View is spelled out instead of the stock role because the stock viewMenu binds Cmd+= / Cmd+-
  // / Cmd+0 to Chromium PAGE zoom, which swallows those keys before the renderer sees them — and
  // the canvas semantic zoom (Overview/Default/Focus) owns them. Page-zooming a terminal cockpit
  // is never wanted anyway. On the host backend only, File adds "Quit and Close All Panes...".
  const menuTemplate = buildAppMenuTemplate({
    platform: process.platform,
    backendKind,
    onQuitAndCloseAllPanes: () => {
      void handleQuitAndCloseAllPanes()
    }
  })
  Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  let viewerFactory: ViewerPtyFactory | undefined
  try {
    viewerFactory = await wireSessionBackend({
      kind: backendKind,
      userDataDir: app.getPath('userData'),
      mainDir: __dirname,
      socket: identity.tmuxSocket,
      setSessionBackend,
      recoveryEnv: process.env,
      log: bootLog,
      onHostControl: (control) => {
        hostControl = control
      },
      chooseRecovery: (refusal) =>
        chooseHostRecovery(refusal, {
          env: process.env,
          logPath: join(app.getPath('userData'), 'session-host', 'host.log'),
          ask: async (box) => (await dialog.showMessageBox(box)).response
        })
    })
  } catch (error) {
    if (!(error instanceof HostRecoveryQuit)) {
      const reason = error instanceof Error ? error.message : String(error)
      dialog.showErrorBox(
        'Session host unavailable',
        `Vibechemy could not connect to or start its terminal session host.\n\n${reason}\n\nRelaunch Vibechemy to retry.\n\nLog: ${join(app.getPath('userData'), 'session-host', 'host.log')}`
      )
    }
    app.quit()
    return
  }

  if (!(await hasTmux())) {
    dialog.showErrorBox(
      backendKind === 'host' ? 'Session host unavailable' : 'tmux required',
      backendKind === 'host'
        ? 'Vibechemy could not reach its terminal session host.\n\nRelaunch Vibechemy to restart it.'
        : 'Vibechemy needs tmux to keep terminals alive.\n\nInstall it with:\n  brew install tmux\n\nThen relaunch.'
    )
    app.quit()
    return
  }

  // Force safe preferences on every embedded viewer. Agent-written HTML from file:// must never
  // gain Node access or a preload.
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (_event, webPreferences) => {
      delete webPreferences.preload
      webPreferences.nodeIntegration = false
      webPreferences.contextIsolation = true
    })
  })
  // Grant media access only to the app renderer on platforms with voice dictation.
  const isOwnRendererOrigin = (url: string): boolean =>
    url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:') || url.startsWith('file://')
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback) => {
    if (process.platform !== 'win32' && permission === 'media' && contents.getType() !== 'webview' && isOwnRendererOrigin(contents.getURL())) {
      return callback(true)
    }
    callback(false)
  })

  const db = openDatabase(join(app.getPath('userData'), 'vibechemy.sqlite'))
  const projects = new ProjectStore(db)
  const bus = new EventBus((event) => mainWindow?.webContents.send(IPC.mcEvent, event))
  const activity = new ActivityLog(db, undefined, () => bus.emit('activity'))
  const knowledge = new KnowledgeStore(db)
  const standards = new StandardsStore(db)
  seedStandards(standards)
  const settings = new SettingsStore(db)
  const artifacts = new ArtifactsService(settings)
  artifacts.startWatching(() => bus.emit('artifacts'))
  // A share must use a public origin. This build has no remote-access service, so minting refuses
  // clearly instead of returning a loopback URL that another device cannot reach.
  const shares = new ShareService({
    artifactsDir: () => settings.get(ARTIFACTS_DIR_KEY),
    publicOrigin: () => null
  })
  const voiceInstallScript = app.isPackaged
    ? join(process.resourcesPath, 'scripts', 'fetch-parakeet.sh')
    : join(app.getAppPath(), 'scripts', 'fetch-parakeet.sh')
  const voice = new VoiceService(
    new AsrRouter(process.platform === 'win32' ? [] : [{ engine: 'parakeet', provider: new ParakeetAsr() }]),
    process.platform === 'win32' ? undefined : voiceInstallScript
  )
  // USAGE: per-agent remaining plan quota ("what's left on each plan"). Remaining-only — the
  // Keychain-reading adapters (Claude, Antigravity) stay behind their explicit opt-in settings.
  const usage = new UsageService((key) => settings.get(key))
  const eventHub = new ControlEventHub()

  const mcpPort = identity.mcpPort
  const mcpUrl = `http://127.0.0.1:${mcpPort}/mcp`
  const mcpTokenPath = join(app.getPath('userData'), 'mcp-token')
  const mcpToken = loadOrCreateToken(mcpTokenPath)

  const extraPresets: Preset[] = []
  const mcBaseDir = join(app.getPath('home'), '.vibechemy')
  let claudeMcpConfig: string | undefined
  try {
    const config = writeOrchestratorConfig(mcBaseDir, mcpToken, mcpUrl, identity.orchestratorDirName)
    claudeMcpConfig = config.mcpConfig
    extraPresets.push(orchestratorPreset(config.mcpConfig), fableOrchestratorPreset(config.mcpConfig))
  } catch (error) {
    console.error('[orchestrator] Claude setup failed:', error)
  }
  try {
    extraPresets.push(codexOrchestratorPreset(mcpTokenPath, mcpUrl))
  } catch (error) {
    console.error('[orchestrator] Codex setup failed:', error)
  }
  try {
    const config = writeOpencodeOrchestratorConfig(mcBaseDir, mcpUrl, identity.orchestratorDirName)
    extraPresets.push(...opencodeOrchestratorPresets(mcpTokenPath, config.config))
  } catch (error) {
    console.error('[orchestrator] OpenCode setup failed:', error)
  }
  try {
    const config = writeGrokOrchestratorHome(mcBaseDir, mcpToken, mcpUrl, identity.orchestratorDirName)
    extraPresets.push(grokOrchestratorPreset(config.grokHome))
  } catch (error) {
    console.error('[orchestrator] Grok setup failed:', error)
  }

  const presets = PresetRegistry.from([...SEED_PRESETS, ...extraPresets])
  const reloadPersonalAgent = (): void => {
    const config = parsePersonalAgent((key) => settings.get(key))
    presets.replaceFamily(PERSONAL_AGENT_PRESET_ID, config ? [personalAgentPreset(config)] : [])
  }
  reloadPersonalAgent()
  presets.replaceFamily('opencode-', presetsFromModels(parseOpencodeModels(settings.get(OPENCODE_MODELS_KEY))))
  presets.replaceFamily('custom-', presetsFromCustomAgents(parseCustomAgents(settings.get(CUSTOM_AGENTS_KEY))))

  const modelSetting = (family: 'claude' | 'codex', role: 'lead' | 'worker'): string | undefined =>
    settings.get(modelSettingKey(family, role))?.trim() || undefined
  const effortSetting = (family: 'claude' | 'codex', role: 'lead' | 'worker'): string | undefined =>
    settings.get(effortSettingKey(family, role))?.trim() || undefined
  const reloadProfiles = (): void => {
    if (claudeMcpConfig) {
      presets.replaceFamily(
        'profile-',
        presetsFromProfiles(parseAgentProfiles(settings.get(PROFILES_KEY)), {
          mcpConfigPath: claudeMcpConfig,
          baseDir: mcBaseDir,
          leadModel: modelSetting('claude', 'lead'),
          workerModel: modelSetting('claude', 'worker')
        })
      )
    }
    presets.replaceFamily('orchestrator-codex', [
      codexOrchestratorPreset(mcpTokenPath, mcpUrl, {
        model: modelSetting('codex', 'lead'),
        effort: effortSetting('codex', 'lead')
      })
    ])
    const codexSeed = SEED_PRESETS.find((preset) => preset.id === 'codex')
    if (codexSeed) {
      presets.replaceFamily('codex', [
        {
          ...codexSeed,
          args: codexModelArgs(modelSetting('codex', 'worker'), effortSetting('codex', 'worker'))
        }
      ])
    }
  }
  reloadProfiles()

  const context = new ContextProvider(undefined, standards, settings)
  const sessions = new SessionManager(db, presets, undefined, context, undefined, undefined, activity)
  const loginWatch = new ClaudeLoginWatch()
  sessions.profileBase = mcBaseDir
  // Spawn capture reads the login watch (stat-fresh via current()) — one identity source for
  // the badge stamp, the staleness IPC, and the change alarm.
  sessions.validateClaudeAccount = (id) => {
    if (id && !parseAgentProfiles(settings.get(PROFILES_KEY)).some((p) => p.id === id && p.agentId === 'claude'))
      throw new Error('Unknown Claude profile')
  }
  sessions.prepareClaudeProfile = (id) => {
    const profile = parseAgentProfiles(settings.get(PROFILES_KEY)).find((p) => p.id === id && p.agentId === 'claude')
    if (!profile) return Promise.reject(new Error('Unknown Claude profile'))
    return prepareClaudeProfile(mcBaseDir, id, { label: profile.label })
  }
  // Identity reads and trust writes for a login; on Windows a reserved device name is refused before any file call.
  const claudeConfigFile = (id: string | null): string => claudeLoginConfigFile(mcBaseDir, homedir(), id)
  const claudeIdentities = new ClaudeIdentityService(claudeConfigFile)
  sessions.trustClaudeFolder = (id, cwd) => trustClaudeFolder(claudeConfigFile(id), cwd)
  const switchLoginStatus = createClaudeProfileStatusReader(accountExecFile)
  sessions.claudeLoginLabel = (id) =>
    id ? (parseAgentProfiles(settings.get(PROFILES_KEY)).find((p) => p.id === id)?.label ?? id) : 'Default login'
  sessions.claudeLoginStatus = async (id) =>
    // Windows has no Keychain: an account's sign-in is a file, checked for existence only, and the default login is
    // not looked up at all (no program is started).
    process.platform === 'win32'
      ? id
        ? claudeProfileSignIn(mcBaseDir, id)
        : 'unknown'
      : (
          await switchLoginStatus.read(
            id ? profileKeychainService(join(mcBaseDir, 'profiles', id)) : CLAUDE_KEYCHAIN_SERVICE,
            false
          )
        ).state
  sessions.refreshClaudeIdentity = (id) => claudeIdentities.refresh(id)
  sessions.accountIdentity = () => loginWatch.current()

  const accountRoster = new LoginRosterCache(() => sessions.list())
  const notifyExit = (id: string): void => {
    accountRoster.invalidate()
    const expected = sessions.wasDeliberate(id)
    const row = sessions.rowById(id)
    const event: SessionExitEvent = {
      id,
      expected,
      lastOutput: expected ? null : (row?.lastOutput ?? null),
      exitCode: expected ? null : (row?.lastExitCode ?? null)
    }
    if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(IPC.sessionExit, event)
  }
  const pty = new PtyBridge(
    (sessionId, data, viewerId) => {
      if (mainWindow && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(IPC.sessionData, { sessionId, data, viewerId })
      }
    },
    (sessionId, snapshot) => {
      void sessions
        .markExitedIfGone(sessionId, snapshot)
        .then((died) => {
          if (died) notifyExit(sessionId)
        })
        .catch(() => {})
    },
    undefined,
    undefined,
    undefined,
    viewerFactory
  )
  sessions.onUnexpectedExit = notifyExit
  const merge = new MergeService(sessions, pty, activity)
  const worktrees = new WorktreeService(projects, sessions)
  const notifySessions = (): void => {
    accountRoster.invalidate()
    bus.emit('sessions')
  }
  const controlPlane = new ControlPlane(
    sessions,
    merge,
    projects,
    notifyExit,
    notifySessions,
    undefined,
    activity,
    knowledge,
    standards,
    settings,
    eventHub,
    artifacts,
    (path) => mainWindow?.webContents.send(IPC.artifactOpen, { path })
  )

  controlPlane.installProjectsNotifier(() => bus.emit('projects'))
  controlPlane.installReservedFolders({
    homeDir: app.getPath('home'),
    dataDirs: allIdentities().map((i) => join(app.getPath('appData'), i.userDataDirName))
  })

  registerIpc({
    presets,
    projects,
    sessions,
    pty,
    merge,
    worktrees,
    activity,
    settings,
    usage,
    voice,
    artifacts,
    shares,
    control: controlPlane,
    profileBase: mcBaseDir,
    claudeLoginRoster: accountRoster,
    claudeAccount: () => loginWatch.current(),
    claudeIdentity: (id, after, unverified) => claudeIdentities.current(id, after, unverified),
    notifyExit,
    notifyProjects: () => bus.emit('projects'),
    notifySessions,
    notifyPresets: () => bus.emit('presets'),
    reloadProfiles,
    reloadPersonalAgent
  })

  await sessions.reconcile()
  await configureServer().catch(() => {})

  let mcp: McpHandle | undefined
  try {
    mcp = await startMcpServer({
      cp: controlPlane,
      token: mcpToken,
      port: mcpPort,
      resolveShare: (token) => shares.resolveToken(token)
    })
    console.log(`[mcp] control plane on ${mcp.url} — token: ${mcpTokenPath}`)
    bootLog({ event: 'mcp', status: 'up', url: mcp.url })
  } catch (error) {
    console.error('[mcp] failed to start control plane:', error)
    bootLog({ event: 'mcp', status: 'failed', error: String(error) })
    if (Notification.isSupported()) {
      new Notification({
        title: 'Vibechemy — control plane offline',
        body: `Could not bind port ${mcpPort}. Orchestrators have no MCP until the app restarts.`
      }).show()
    }
  }

  app.on('before-quit', () => {
    void mcp?.stop()
    shares.revokeAll()
    voice.dispose()
    pty.disposeAll()
    bus.dispose()
  })

  let savedBounds: Partial<Electron.Rectangle> | undefined
  try {
    const raw = settings.get('window.bounds')
    if (raw) {
      const bounds = JSON.parse(raw) as Electron.Rectangle
      const display = screen.getDisplayMatching(bounds)
      if (display && [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) savedBounds = bounds
    }
  } catch {
    // Invalid saved bounds fall back to the defaults.
  }
  createWindow(savedBounds)
  initUpdater(() => mainWindow)

  let boundsTimer: NodeJS.Timeout | null = null
  const saveBounds = (): void => {
    if (boundsTimer) clearTimeout(boundsTimer)
    boundsTimer = setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) settings.set('window.bounds', JSON.stringify(mainWindow.getBounds()))
    }, 500)
  }
  mainWindow?.on('resize', saveBounds)
  mainWindow?.on('move', saveBounds)

  let lastReconcile = 0
  mainWindow?.on('focus', () => {
    const now = Date.now()
    if (now - lastReconcile < 5000) return
    lastReconcile = now
    void sessions.reconcile().catch((error) => console.error('[reconcile on focus]', error))
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
