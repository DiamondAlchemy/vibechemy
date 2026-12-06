import type { SpawnFailureKind, Headroom } from './sessions/spawnFailure'
import type { Project, Preset, SessionRecord } from './types'

export const IPC = {
  profileSignIn: 'profile:sign-in', // open a login pane for an account profile (bare CLI in its isolated creds dir)
  profileRefreshIdentity: 'profile:refresh-identity',
  profileSwitch: 'profile:switch', // relaunch this exact Claude pane on another login, preserving its role/conversation
  profileStatus: 'profile:status', // tri-state account presence + optional opted-in tier; never tokens
  accountClaude: 'account:claude', // current default-credential Claude login (identity only — badge staleness)
  sessionSpawn: 'session:spawn',
  sessionList: 'session:list',
  sessionListAll: 'session:list-all', // ALL projects' sessions (session:list with null = Scratch, NOT all)
  sessionKill: 'session:kill',
  sessionRevive: 'session:revive',
  orchestratorsClosed: 'orchestrator:closed',
  orchestratorReopen: 'orchestrator:reopen',
  orchestratorReopenDismiss: 'orchestrator:reopen-dismiss',
  paneContextMenu: 'pane:context-menu',
  paneCancelCopyMode: 'pane:cancel-copy-mode', // exit tmux copy-mode on a pane (the focusing-click un-stick)
  sessionRename: 'session:rename',
  paneType: 'pane:type',
  sessionDetach: 'session:detach',
  sessionWrite: 'session:write',
  sessionResize: 'session:resize',
  sessionAttach: 'session:attach',
  sessionData: 'session:data',
  sessionViewerFailed: 'session:viewer-failed', // main → renderer: a self-heal re-attach could not spawn a viewer
  sessionExit: 'session:exit',
  mcEvent: 'mc:event',
  presetList: 'preset:list',
  projectList: 'project:list',
  projectCreate: 'project:create',
  projectOpen: 'project:open',
  projectDelete: 'project:delete',
  dialogPickFolder: 'dialog:pick-folder',
  dialogPickImage: 'dialog:pick-image',
  sessionDiff: 'session:diff',
  sessionPrecheck: 'session:precheck',
  sessionMerge: 'session:merge',
  sessionDiscard: 'session:discard',
  worktreeLeftovers: 'worktree:leftovers',
  worktreesList: 'worktrees:list',
  worktreesRemove: 'worktrees:remove',
  handoffToPersonalAgent: 'activity:handoff-personal-agent',
  activityFeed: 'activity:feed',
  agentsStatus: 'agents:status', // probe installed/authed state of every agent CLI family
  paneHistory: 'session:history',
  appVersion: 'app:version', // package.json version via app.getVersion() → the titlebar "vX.Y"
  voiceStatus: 'voice:status', // honest on-device speech recognition availability
  voiceTranscribe: 'voice:transcribe', // mono PCM16 WAV ArrayBuffer → local transcript
  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  usageReport: 'usage:report', // per-agent remaining plan usage (quota left) → UsageReport
  artifactsList: 'artifacts:list',
  artifactShare: 'artifacts:share', // mint a short-lived secret link for ONE artifact → ArtifactShare
  artifactShareRevoke: 'artifacts:share-revoke', // kill a link immediately
  artifactSharesActive: 'artifacts:shares-active', // live links (for the panel) → ArtifactShare[]
  artifactOpen: 'artifacts:open', // main → renderer: open this artifact path in the viewer
  shellOpenPath: 'shell:open-path',
  updatesReady: 'updates:ready', // main → renderer: an update finished downloading (UpdateReadyMsg)
  updatesInstall: 'updates:install' // renderer → main: quit and apply the downloaded update
} as const

export interface SessionDataMsg {
  sessionId: string
  data: string
  /** Unique renderer viewer generation; stale attach clients can never write into a replacement xterm. */
  viewerId: string
}

/** Result of a viewer attach. On failure the pane shows `message` in place of a blank terminal. */
export type AttachReply =
  | { ok: true }
  | { ok: false; kind: SpawnFailureKind; message: string; reason: string; headroom: Headroom | null }
/** Pushed when main's self-heal re-attach fails for a viewer the renderer did not just ask for. */
export type SessionViewerFailedMsg = Extract<AttachReply, { ok: false }> & { sessionId: string; viewerId: string }

export interface SessionExitEvent {
  id: string
  /** true = deliberate end (UI close / merge / discard); false = the CLI died on its own. */
  expected: boolean
  /** Bounded final terminal tail for an unexpected exit; null when unavailable or deliberate. */
  lastOutput?: string | null
  /** Exit code reported by the pane's pty attach client. */
  exitCode?: number | null
}

export interface DiffResult {
  ok: boolean
  diff: string
  files: number
  message?: string
}

export interface PrecheckResult {
  configured: boolean
  command?: string
  exitCode: number | null
  output: string
}

export interface MergeResult {
  ok: boolean
  conflict?: boolean
  message: string
  mergedInto?: string
}

/** A live share link for one artifact. The token rides inside `url`; the QR encodes the same. */
export interface ArtifactShare {
  ok: boolean
  token?: string
  url?: string
  /** data: URL of a QR image for the link — the phone path is "point camera, done". */
  qr?: string
  filename?: string
  expiresAt?: number
  message?: string
}

/** Sent when the auto-updater has a downloaded update staged and ready to apply. */
export interface UpdateReadyMsg {
  version: string
}

/** Honest on-device speech-recognition state for Settings and push-to-talk. */
export interface VoiceStatus {
  available: boolean
  engine?: string
  model?: string
  modelPath?: string
  modelInstalled?: boolean
  reason?: string
  /** Shell-safe command for the visible model-download pane. */
  downloadCommand?: string
}

export type { Project, Preset, SessionRecord }
