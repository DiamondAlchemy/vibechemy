import type { ProfileAccountStatus } from '@shared/agents/profileIdentity'
import type { AttachReply, SessionViewerFailedMsg } from '@shared/ipc'
import { clipboard, contextBridge, ipcRenderer, webUtils } from 'electron'
import { electronAPI } from '@electron-toolkit/preload'
import { IPC } from '@shared/ipc'
import type {
  ArtifactShare,
  DiffResult,
  MergeResult,
  PrecheckResult,
  SessionDataMsg,
  SessionExitEvent,
  UpdateReadyMsg,
  VoiceStatus
} from '@shared/ipc'
import type { McEvent } from '@shared/events'
import type { AgentStatus } from '@shared/agents/catalog'
import type {
  ActivityEvent,
  ArtifactList,
  Preset,
  Project,
  SessionRecord,
  UsageReport,
  WorktreeEntry
} from '@shared/types'

type HandoffResult = { ok: boolean; sessionId: string | null; summoned: boolean; message?: string }

const api = {
  platform: process.platform,
  spawnSession: (presetId: string, projectId: string | null, isolate = false, cwd?: string): Promise<SessionRecord> =>
    ipcRenderer.invoke(IPC.sessionSpawn, { presetId, projectId, isolate, cwd }),
  listSessions: (projectId: string | null): Promise<SessionRecord[]> => ipcRenderer.invoke(IPC.sessionList, projectId),
  listAllSessions: (): Promise<SessionRecord[]> => ipcRenderer.invoke(IPC.sessionListAll),
  killSession: (id: string): Promise<void> => ipcRenderer.invoke(IPC.sessionKill, id),
  reviveSession: (id: string): Promise<{ ok: boolean; message?: string; newId?: string }> =>
    ipcRenderer.invoke(IPC.sessionRevive, id),
  orchestratorsClosed: (): Promise<SessionRecord[]> => ipcRenderer.invoke(IPC.orchestratorsClosed),
  reopenOrchestrator: (id: string): Promise<{ ok: boolean; message?: string; newId?: string }> =>
    ipcRenderer.invoke(IPC.orchestratorReopen, id),
  dismissClosedOrchestrator: (id: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC.orchestratorReopenDismiss, id),
  profileSignIn: (
    id: string,
    projectId: string | null
  ): Promise<{ ok: boolean; sessionId?: string; message?: string }> =>
    ipcRenderer.invoke(IPC.profileSignIn, { id, projectId }),
  profileRefreshIdentity: (id: string | null): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke(IPC.profileRefreshIdentity, id),
  profileSwitch: (
    sessionId: string,
    profileId: string | null
  ): Promise<import('@shared/sessions/claudeSwitch').SwitchAccountResult> =>
    ipcRenderer.invoke(IPC.profileSwitch, { sessionId, profileId }),
  profileStatus: (): Promise<ProfileAccountStatus[]> => ipcRenderer.invoke(IPC.profileStatus),
  claudeAccount: (
    sessionId?: string
  ): Promise<{
    email: string | null
    livePaneCount?: number
    label?: string
    unverified?: boolean
    verifying?: boolean
    refreshPending?: boolean
  }> => ipcRenderer.invoke(IPC.accountClaude, sessionId),
  renameSession: (
    id: string,
    patch: { title?: string; callsign?: string }
  ): Promise<{ ok: boolean; message?: string }> => ipcRenderer.invoke(IPC.sessionRename, { id, ...patch }),
  paneType: (id: string, text: string, submit: boolean): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke(IPC.paneType, { id, text, submit }),
  paneContextMenu: (selection: string): void => ipcRenderer.send(IPC.paneContextMenu, selection),
  paneCancelCopyMode: (id: string): void => ipcRenderer.send(IPC.paneCancelCopyMode, id),
  attach: (id: string, cols: number, rows: number, viewerId: string): Promise<AttachReply> =>
    ipcRenderer.invoke(IPC.sessionAttach, { id, cols, rows, viewerId }),
  onViewerFailed: (cb: (msg: SessionViewerFailedMsg) => void): (() => void) => {
    const h = (_: unknown, msg: SessionViewerFailedMsg): void => cb(msg)
    ipcRenderer.on(IPC.sessionViewerFailed, h)
    return () => {
      ipcRenderer.removeListener(IPC.sessionViewerFailed, h)
    }
  },
  detach: (id: string): Promise<void> => ipcRenderer.invoke(IPC.sessionDetach, id),
  write: (id: string, data: string): void => ipcRenderer.send(IPC.sessionWrite, { id, data }),
  resize: (id: string, cols: number, rows: number): void => ipcRenderer.send(IPC.sessionResize, { id, cols, rows }),
  onData: (cb: (msg: SessionDataMsg) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, msg: SessionDataMsg): void => cb(msg)
    ipcRenderer.on(IPC.sessionData, handler)
    return () => ipcRenderer.removeListener(IPC.sessionData, handler)
  },
  onExit: (cb: (event: SessionExitEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: SessionExitEvent): void => cb(ev)
    ipcRenderer.on(IPC.sessionExit, handler)
    return () => ipcRenderer.removeListener(IPC.sessionExit, handler)
  },
  onMcEvent: (cb: (event: McEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, ev: McEvent): void => cb(ev)
    ipcRenderer.on(IPC.mcEvent, handler)
    return () => ipcRenderer.removeListener(IPC.mcEvent, handler)
  },
  onArtifactOpen: (cb: (path: string) => void): (() => void) => {
    const h = (_: unknown, p: { path: string }): void => cb(p.path)
    ipcRenderer.on(IPC.artifactOpen, h)
    return () => {
      ipcRenderer.removeListener(IPC.artifactOpen, h)
    }
  },
  listPresets: (): Promise<Preset[]> => ipcRenderer.invoke(IPC.presetList),
  listProjects: (): Promise<Project[]> => ipcRenderer.invoke(IPC.projectList),
  createProject: (name: string, rootPath: string): Promise<Project> =>
    ipcRenderer.invoke(IPC.projectCreate, { name, rootPath }),
  openProject: (id: string): Promise<{ sessions: SessionRecord[] }> => ipcRenderer.invoke(IPC.projectOpen, id),
  deleteProject: (id: string, opts?: { force?: boolean }): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke(IPC.projectDelete, id, opts),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke(IPC.dialogPickFolder),
  pickImage: (): Promise<string | null> => ipcRenderer.invoke(IPC.dialogPickImage),
  pathForFile: (file: File): string => webUtils.getPathForFile(file),
  clipboardWriteText: (text: string): void => clipboard.writeText(text),
  sessionDiff: (id: string): Promise<DiffResult> => ipcRenderer.invoke(IPC.sessionDiff, id),
  sessionPrecheck: (id: string): Promise<PrecheckResult> => ipcRenderer.invoke(IPC.sessionPrecheck, id),
  sessionMerge: (id: string): Promise<MergeResult> => ipcRenderer.invoke(IPC.sessionMerge, id),
  sessionDiscard: (id: string): Promise<MergeResult> => ipcRenderer.invoke(IPC.sessionDiscard, id),
  listLeftovers: (projectId: string | null): Promise<SessionRecord[]> =>
    ipcRenderer.invoke(IPC.worktreeLeftovers, projectId),
  listWorktrees: (): Promise<WorktreeEntry[]> => ipcRenderer.invoke(IPC.worktreesList),
  removeWorktree: (path: string, force = false): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke(IPC.worktreesRemove, { path, force }),
  handoffToPersonalAgent: (projectId: string | null): Promise<HandoffResult> =>
    ipcRenderer.invoke(IPC.handoffToPersonalAgent, projectId),
  agentsStatus: (): Promise<AgentStatus[]> => ipcRenderer.invoke(IPC.agentsStatus),
  activityFeed: (): Promise<ActivityEvent[]> => ipcRenderer.invoke(IPC.activityFeed),
  paneHistory: (id: string): Promise<string> => ipcRenderer.invoke(IPC.paneHistory, id),
  getAppVersion: (): Promise<string> => ipcRenderer.invoke(IPC.appVersion),
  voiceStatus: (): Promise<VoiceStatus> => ipcRenderer.invoke(IPC.voiceStatus),
  voiceTranscribe: (wav: ArrayBuffer): Promise<string> => ipcRenderer.invoke(IPC.voiceTranscribe, wav),
  getSetting: (key: string): Promise<string | null> => ipcRenderer.invoke(IPC.settingsGet, key),
  setSetting: (key: string, value: string): Promise<void> => ipcRenderer.invoke(IPC.settingsSet, { key, value }),
  getUsageReport: (): Promise<UsageReport> => ipcRenderer.invoke(IPC.usageReport),
  listArtifacts: (): Promise<ArtifactList> => ipcRenderer.invoke(IPC.artifactsList),
  shareArtifact: (path: string): Promise<ArtifactShare> => ipcRenderer.invoke(IPC.artifactShare, path),
  revokeArtifactShare: (token: string): Promise<boolean> => ipcRenderer.invoke(IPC.artifactShareRevoke, token),
  openPath: (path: string): Promise<string> => ipcRenderer.invoke(IPC.shellOpenPath, path),
  onUpdateReady: (cb: (msg: UpdateReadyMsg) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, msg: UpdateReadyMsg): void => cb(msg)
    ipcRenderer.on(IPC.updatesReady, handler)
    return () => ipcRenderer.removeListener(IPC.updatesReady, handler)
  },
  installUpdate: (): Promise<void> => ipcRenderer.invoke(IPC.updatesInstall)
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI)
    contextBridge.exposeInMainWorld('api', api)
  } catch (error) {
    console.error(error)
  }
} else {
  const exposed = window as unknown as { electron: typeof electronAPI; api: typeof api }
  exposed.electron = electronAPI
  exposed.api = api
}

export type Api = typeof api
