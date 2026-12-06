import { describe, expect, it } from 'vitest'
import { classifyClaudeConfigKey, sharedClaudeConfig, mergeSharedClaudeConfig } from './claudeConfig'

// Synthetic 2.1.287 config: no operator config or credentials are read by these tests.
const migratedConfig = {
  migrationVersion: 14,
  opusProMigrationComplete: true,
  sonnet1m45MigrationComplete: true,
  opusProMigrationTimestamp: 1,
  sonnet45To46MigrationTimestamp: 2,
  fable5ToFableAliasMigrationTimestamp: 3,
  legacyOpusMigrationTimestamp: 4,
  hasResetAutoModeOptInForDefaultOffer: true,
  seenNotifications: { 'subscription-switch': 1 },
  officialMarketplaceAutoInstallAttempted: true,
  officialMarketplaceAutoInstalled: false,
  officialMarketplaceAutoInstallFailReason: 'git_unavailable',
  officialMarketplaceAutoInstallRetryCount: 2,
  officialMarketplaceAutoInstallLastAttemptTime: 100,
  officialMarketplaceAutoInstallNextRetryTime: 200,
  oauthAccount: { emailAddress: 'private@example.com' },
  hasCompletedOnboarding: true,
  mcpServers: {},
  projects: { '/repo': { hasTrustDialogAccepted: true } }
}

describe('Claude config boundary', () => {
  it('carries every audited migration and marketplace setup marker into a fresh profile', () => {
    for (const key of Object.keys(migratedConfig).filter((key) => /migration|Migration|AutoInstall/.test(key)))
      expect(classifyClaudeConfigKey(key), key).toBe('shared')
    const expected = Object.fromEntries(Object.entries(migratedConfig).filter(([key]) => key !== 'oauthAccount'))
    expect(sharedClaudeConfig(migratedConfig)).toEqual(expected)
  })

  it('keeps profile-only MCP names globally and per project; default wins conflicts', () => {
    const local = { private: { command: 'local' }, collision: { command: 'old' } }
    const shared = { shared: { command: 'shared' }, collision: { command: 'default' } }
    const result = mergeSharedClaudeConfig(
      { mcpServers: local, projects: { '/repo': { mcpServers: local, lastCost: 7 } } },
      { mcpServers: shared, projects: { '/repo': { mcpServers: shared } } }
    )
    expect(result.mcpServers).toEqual({ ...local, ...shared })
    expect(result.projects).toEqual({ '/repo': { mcpServers: { ...local, ...shared }, lastCost: 7 } })
    expect(mergeSharedClaudeConfig({ mcpServers: local }, {}).mcpServers).toEqual(local)
  })

  it.each(['hasTrustDialogAccepted', 'hasClaudeMdExternalIncludesApproved', 'hasClaudeMdExternalIncludesWarningShown'])(
    '%s is monotonic in either direction',
    (key) => {
      for (const [profile, defaults] of [
        [true, false],
        [false, true],
        [true, true],
        [false, false]
      ]) {
        expect(
          mergeSharedClaudeConfig(
            { projects: { '/repo': { [key]: profile } } },
            { projects: { '/repo': { [key]: defaults } } }
          ).projects
        ).toEqual({ '/repo': { [key]: profile || defaults } })
      }
    }
  )

  it.each([
    'allowedTools',
    'mcpContextUris',
    'enabledMcpServers',
    'disabledMcpServers',
    'enabledMcpjsonServers',
    'disabledMcpjsonServers'
  ])('%s unions profile and default entries without duplicates', (key) => {
    expect(
      mergeSharedClaudeConfig(
        { projects: { '/repo': { [key]: ['profile', 'both'] } } },
        { projects: { '/repo': { [key]: ['both', 'default'] } } }
      ).projects
    ).toEqual({ '/repo': { [key]: ['profile', 'both', 'default'] } })
  })

  it('shares only known user/machine keys; unknown keys and account state stay private', () => {
    for (const key of ['mcpServers', 'projects', 'theme', 'hasCompletedOnboarding'])
      expect(classifyClaudeConfigKey(key)).toBe('shared')
    for (const key of [
      'oauthAccount',
      'modelAccessCache',
      'orgModelDefaultCache',
      'additionalModelOptionsCache',
      'additionalModelCostsCache',
      'additionalModelOptionsAnsweredAt',
      'overageCreditGrantCache',
      'passesEligibilityCache',
      'cachedExtraUsageDisabledReason',
      'hasAvailableSubscription',
      'subscriptionNoticeCount',
      'groveConfigCache',
      'cachedGrowthBookFeatures',
      'cachedExperimentFeatures',
      'cachedExperimentData',
      'penguinModeOrgEnabled',
      'claudeAiMcpEverConnected',
      'promoStartupStatusCache',
      'bridgeOauthDeadFailCount',
      'userID',
      'futureAccountCache',
      'env',
      'apiKey'
    ])
      expect(classifyClaudeConfigKey(key)).toBe('private')
  })
  it('seeds onboarding, MCP and trust without copying account or project billing caches', () => {
    expect(
      sharedClaudeConfig({
        oauthAccount: { emailAddress: 'wrong' },
        futureCache: 1,
        mcpServers: { shared: { command: 'server' } },
        hasCompletedOnboarding: false,
        projects: { '/repo': { hasTrustDialogAccepted: true, allowedTools: ['Read'], lastCost: 12, oauthAccount: {} } }
      })
    ).toEqual({
      hasCompletedOnboarding: true,
      mcpServers: { shared: { command: 'server' } },
      projects: { '/repo': { hasTrustDialogAccepted: true, allowedTools: ['Read'] } }
    })
  })
  it('refreshes default trust/MCP while preserving the latest CLI private keys and other project data', () => {
    expect(
      mergeSharedClaudeConfig(
        {
          oauthAccount: { emailAddress: 'right' },
          modelAccessCache: 7,
          projects: { '/repo': { lastCost: 1 }, '/profile-only': { hasTrustDialogAccepted: true } }
        },
        { mcpServers: {}, projects: { '/repo': { hasTrustDialogAccepted: true } } }
      )
    ).toEqual({
      hasCompletedOnboarding: true,
      oauthAccount: { emailAddress: 'right' },
      modelAccessCache: 7,
      mcpServers: {},
      projects: {
        '/repo': { lastCost: 1, hasTrustDialogAccepted: true },
        '/profile-only': { hasTrustDialogAccepted: true }
      }
    })
  })
})

describe('migration progress never regresses', () => {
  it('keeps 14 after the profile migrates from a default still at 12', () => {
    const first = mergeSharedClaudeConfig({}, { migrationVersion: 12, opusProMigrationComplete: false })
    const migrated = { ...first, migrationVersion: 14, opusProMigrationComplete: true }
    expect(mergeSharedClaudeConfig(migrated, { migrationVersion: 12, opusProMigrationComplete: false })).toMatchObject({
      migrationVersion: 14,
      opusProMigrationComplete: true
    })
  })
  it.each([
    'opusProMigrationComplete',
    'sonnet1m45MigrationComplete',
    'hasResetAutoModeOptInForDefaultOffer',
    'officialMarketplaceAutoInstalled',
    'officialMarketplaceAutoInstallAttempted'
  ])('%s stays truthy on either side', (key) => {
    expect(mergeSharedClaudeConfig({ [key]: true }, { [key]: false })[key]).toBe(true)
    expect(mergeSharedClaudeConfig({ [key]: false }, { [key]: true })[key]).toBe(true)
  })
  it.each([
    'opusProMigrationTimestamp',
    'sonnet45To46MigrationTimestamp',
    'fable5ToFableAliasMigrationTimestamp',
    'legacyOpusMigrationTimestamp'
  ])('%s keeps the newer completion timestamp', (key) => {
    expect(mergeSharedClaudeConfig({ [key]: 200 }, { [key]: 100 })[key]).toBe(200)
    expect(mergeSharedClaudeConfig({ [key]: 100 }, { [key]: 200 })[key]).toBe(200)
  })
  it('ignores invalid migration versions', () => {
    expect(mergeSharedClaudeConfig({ migrationVersion: 14 }, { migrationVersion: '15' }).migrationVersion).toBe(14)
    expect(mergeSharedClaudeConfig({ migrationVersion: '15' }, { migrationVersion: 14 }).migrationVersion).toBe(14)
    expect(
      mergeSharedClaudeConfig({ migrationVersion: '15' }, { migrationVersion: null }).migrationVersion
    ).toBeUndefined()
  })
  it('keeps the retry/backoff snapshot from the latest attempt, including its reason', () => {
    const old = {
      officialMarketplaceAutoInstallLastAttemptTime: 100,
      officialMarketplaceAutoInstallNextRetryTime: 200,
      officialMarketplaceAutoInstallRetryCount: 8,
      officialMarketplaceAutoInstallFailReason: 'old'
    }
    const recent = {
      officialMarketplaceAutoInstallLastAttemptTime: 300,
      officialMarketplaceAutoInstallNextRetryTime: 400,
      officialMarketplaceAutoInstallRetryCount: 1,
      officialMarketplaceAutoInstallFailReason: 'recent'
    }
    expect(mergeSharedClaudeConfig(recent, old)).toMatchObject(recent)
    expect(mergeSharedClaudeConfig(old, recent)).toMatchObject(recent)
  })
})
