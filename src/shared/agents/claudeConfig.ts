/** Claude 2.1.287's config mixes user preferences, trust, and account caches. Copy by
 * allowlist, never by a blacklist of today's cache names. New keys stay private until audited.
 * In particular userID, env, API-key approvals, experiments, billing/model caches,
 * OAuth/bridge state and remote-account rosters are NOT machine preferences. */
const SHARED_KEYS = new Set([
  'mcpServers',
  'projects',
  'hasCompletedOnboarding',
  'lastOnboardingVersion',
  // Shared settings/plugins must not be migrated again just because identity moved.
  // Audited against 2.1.287; migration timestamps are UI provenance, not account state.
  'migrationVersion',
  'opusProMigrationComplete',
  'sonnet1m45MigrationComplete',
  'opusProMigrationTimestamp',
  'sonnet45To46MigrationTimestamp',
  'fable5ToFableAliasMigrationTimestamp',
  'legacyOpusMigrationTimestamp',
  'hasResetAutoModeOptInForDefaultOffer',
  'seenNotifications',
  'officialMarketplaceAutoInstallAttempted',
  'officialMarketplaceAutoInstalled',
  'officialMarketplaceAutoInstallFailReason',
  'officialMarketplaceAutoInstallRetryCount',
  'officialMarketplaceAutoInstallLastAttemptTime',
  'officialMarketplaceAutoInstallNextRetryTime',
  'theme',
  'preferredNotifChannel',
  'verbose',
  'editorMode',
  'diffTool',
  'autoCompactEnabled',
  'autoScrollEnabled',
  'showTurnDuration',
  'externalEditorContext',
  'showMessageTimestamps',
  'showExpandedTodos',
  'briefTranscript',
  'messageIdleNotifThresholdMs',
  'autoConnectIde',
  'autoInstallIdeExtension',
  'fileCheckpointingEnabled',
  'terminalProgressBarEnabled',
  'respectGitignore',
  'copyFullResponse',
  'installMethod',
  'autoUpdates',
  'autoUpdatesProtectedForNative',
  'optionAsMetaKeyInstalled',
  'appleTerminalBackupPath',
  'appleTerminalSetupInProgress',
  'deepLinkTerminal',
  'hasUsedBackslashReturn',
  'showSpinnerTree'
])
export const PROJECT_APPROVAL_KEYS = new Set([
  'hasTrustDialogAccepted',
  'hasClaudeMdExternalIncludesApproved',
  'hasClaudeMdExternalIncludesWarningShown'
])
export const PROJECT_LIST_KEYS = new Set([
  'allowedTools',
  'mcpContextUris',
  'enabledMcpServers',
  'disabledMcpServers',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers'
])
const PROJECT_KEYS = new Set([...PROJECT_APPROVAL_KEYS, ...PROJECT_LIST_KEYS, 'mcpServers'])

export function classifyClaudeConfigKey(key: string): 'shared' | 'private' {
  return SHARED_KEYS.has(key) ? 'shared' : 'private'
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function sharedClaudeConfig(config: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(config).filter(([key]) => classifyClaudeConfigKey(key) === 'shared')
  const shared = Object.fromEntries(entries)
  if ('projects' in shared) {
    shared.projects = Object.fromEntries(
      Object.entries(object(shared.projects)).map(([path, project]) => [
        path,
        Object.fromEntries(Object.entries(object(project)).filter(([key]) => PROJECT_KEYS.has(key)))
      ])
    )
  }
  shared.hasCompletedOnboarding = true
  return shared
}

/** Keep profile-local approvals and MCP names; default wins same-name MCP conflicts.
 * Never replace entire project records (costs/session pointers are private). */
export function mergeSharedClaudeConfig(
  current: Record<string, unknown>,
  defaults: Record<string, unknown>
): Record<string, unknown> {
  const shared = sharedClaudeConfig(defaults)
  if (shared.projects) {
    const projects = { ...object(current.projects) }
    for (const [path, project] of Object.entries(object(shared.projects))) {
      const merged = { ...object(projects[path]) }
      for (const [key, value] of Object.entries(object(project))) {
        if (key === 'mcpServers') merged[key] = { ...object(merged[key]), ...object(value) }
        else if (PROJECT_APPROVAL_KEYS.has(key)) merged[key] = merged[key] === true || value === true
        else if (Array.isArray(value)) {
          const local = merged[key]
          merged[key] = [...new Set([...(Array.isArray(local) ? local : []), ...value])]
        } else merged[key] = value
      }
      projects[path] = merged
    }
    shared.projects = projects
  }
  const result = { ...current, ...shared, mcpServers: { ...object(current.mcpServers), ...object(shared.mcpServers) } }
  preserveMigrationProgress(result, current, shared)
  return result
}

const RETRY_KEYS = [
  'officialMarketplaceAutoInstallFailReason',
  'officialMarketplaceAutoInstallRetryCount',
  'officialMarketplaceAutoInstallLastAttemptTime',
  'officialMarketplaceAutoInstallNextRetryTime'
] as const
function numeric(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function preserveMigrationProgress(
  result: Record<string, unknown>,
  current: Record<string, unknown>,
  shared: Record<string, unknown>
): void {
  const versions = [current.migrationVersion, shared.migrationVersion].filter(numeric)
  if (versions.length) result.migrationVersion = Math.max(...versions)
  else delete result.migrationVersion
  for (const key of SHARED_KEYS) {
    if (
      !(
        /Migration(?:Complete|Timestamp)$/.test(key) ||
        key === 'hasResetAutoModeOptInForDefaultOffer' ||
        key === 'officialMarketplaceAutoInstalled' ||
        key === 'officialMarketplaceAutoInstallAttempted'
      )
    )
      continue
    if (current[key]) {
      const local = current[key],
        incoming = shared[key]
      result[key] = numeric(local) && numeric(incoming) ? Math.max(local, incoming) : local
    }
  }
  // Retry counts can reset; keep the coherent snapshot from the latest attempt, not a mix
  // of an old high retry count/reason and new timestamps. Untimed ties preserve local state.
  const attempt = (v: Record<string, unknown>): number =>
    numeric(v.officialMarketplaceAutoInstallLastAttemptTime) ? v.officialMarketplaceAutoInstallLastAttemptTime : -1
  const next = (v: Record<string, unknown>): number =>
    numeric(v.officialMarketplaceAutoInstallNextRetryTime) ? v.officialMarketplaceAutoInstallNextRetryTime : -1
  if (RETRY_KEYS.some((key) => Object.hasOwn(current, key))) {
    const source =
      attempt(current) > attempt(shared) || (attempt(current) === attempt(shared) && next(current) >= next(shared))
        ? current
        : shared
    for (const key of RETRY_KEYS) {
      if (Object.hasOwn(source, key)) result[key] = source[key]
      else delete result[key]
    }
  }
}
