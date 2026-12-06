import { mergeSharedClaudeConfig, sharedClaudeConfig, PROJECT_APPROVAL_KEYS, PROJECT_LIST_KEYS } from './claudeConfig'

type Config = Record<string, unknown>
type Hash = (value: unknown) => string
type ScopeProvenance = Record<string, string | string[] | Record<string, string>>
export interface ClaudeSharedProvenance {
  mcpServers: Record<string, string>
  projects: Record<string, ScopeProvenance>
}
export interface ClaudeProvenanceFile {
  version: 1
  copied: ClaudeSharedProvenance
  /** Write-ahead hashes disambiguate an interruption between the two atomic publications. */
  pending?: { before: string; after: string; copied: ClaudeSharedProvenance }
}

function object(value: unknown): Config {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Config) : {}
}

/**
 * Only the scopes whose copied values can later be revoked. Private CLI writes do not change
 * this digest, so they do not interfere with recovery of an interrupted Vibechemy publication.
 */
export function trackedClaudeConfig(config: Config): Config {
  const shared = sharedClaudeConfig(config)
  return { mcpServers: object(shared.mcpServers), projects: object(shared.projects) }
}

function pruneScope(current: Config, defaults: Config, previous: ScopeProvenance, hash: Hash): Config {
  const result = { ...current }
  for (const [key, copied] of Object.entries(previous)) {
    if (key === 'mcpServers') {
      const local = { ...object(current.mcpServers) },
        incoming = object(defaults.mcpServers)
      for (const [name, digest] of Object.entries(object(copied))) {
        if (!Object.hasOwn(incoming, name) && Object.hasOwn(local, name) && hash(local[name]) === digest)
          delete local[name]
      }
      if (Object.hasOwn(current, key)) result[key] = local
    } else if (PROJECT_LIST_KEYS.has(key) && Array.isArray(copied)) {
      const local = current[key],
        incoming = defaults[key]
      if (!Array.isArray(local)) continue
      const inherited = new Set(copied),
        retained = new Set(Array.isArray(incoming) ? incoming.map(hash) : [])
      result[key] = local.filter((item) => !inherited.has(hash(item)) || retained.has(hash(item)))
    } else if (
      PROJECT_APPROVAL_KEYS.has(key) &&
      (!Object.hasOwn(defaults, key) || defaults[key] === false) &&
      Object.hasOwn(current, key) &&
      hash(current[key]) === copied
    ) {
      if (Object.hasOwn(defaults, key)) result[key] = defaults[key]
      else delete result[key]
    }
  }
  return result
}

function captureScope(defaults: Config, result: Config, hash: Hash): ScopeProvenance {
  const entries: [string, string | string[] | Record<string, string>][] = []
  for (const [key, value] of Object.entries(defaults)) {
    if (key === 'mcpServers') {
      const local = object(result.mcpServers)
      entries.push([
        key,
        Object.fromEntries(
          Object.entries(object(value))
            .filter(([name, definition]) => Object.hasOwn(local, name) && hash(local[name]) === hash(definition))
            .map(([name, definition]) => [name, hash(definition)])
        )
      ])
    } else if (PROJECT_LIST_KEYS.has(key) && Array.isArray(value)) {
      const local = result[key],
        present = new Set(Array.isArray(local) ? local.map(hash) : [])
      entries.push([key, [...new Set(value.map(hash).filter((digest) => present.has(digest)))]])
    } else if (PROJECT_APPROVAL_KEYS.has(key) && typeof value === 'boolean' && result[key] === value) {
      entries.push([key, hash(value)])
    }
  }
  return Object.fromEntries(entries)
}

/** Revoke only unchanged inherited values, then compose the existing merge seam. Missing
 * provenance means no deletions. Array items are identified by digest, never copied verbatim. */
export function mergeTrackedClaudeConfig(
  current: Config,
  defaults: Config,
  previous: ClaudeSharedProvenance | undefined,
  hash: Hash
): { config: Config; copied: ClaudeSharedProvenance } {
  const shared = trackedClaudeConfig(defaults)
  const pruned = pruneScope(current, shared, { mcpServers: previous?.mcpServers ?? {} }, hash)
  const defaultProjects = object(shared.projects)
  const projects = Object.fromEntries(
    Object.entries(object(current.projects)).map(([path, value]) => [
      path,
      previous && Object.hasOwn(previous.projects, path)
        ? pruneScope(object(value), object(defaultProjects[path]), previous.projects[path], hash)
        : value
    ])
  )
  if (Object.hasOwn(current, 'projects')) pruned.projects = projects
  const config = mergeSharedClaudeConfig(pruned, defaults)
  const copiedGlobal = captureScope({ mcpServers: shared.mcpServers }, config, hash)
  const resultProjects = object(config.projects)
  return {
    config,
    copied: {
      mcpServers: copiedGlobal.mcpServers as Record<string, string>,
      projects: Object.fromEntries(
        Object.entries(defaultProjects).map(([path, value]) => [
          path,
          captureScope(object(value), object(resultProjects[path]), hash)
        ])
      )
    }
  }
}

const isHash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
function record(value: unknown): value is Config {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function hashMap(value: unknown): boolean {
  return record(value) && Object.values(value).every(isHash)
}
function provenance(value: unknown): value is ClaudeSharedProvenance {
  if (
    !record(value) ||
    Object.keys(value).some((key) => key !== 'mcpServers' && key !== 'projects') ||
    !hashMap(value.mcpServers) ||
    !record(value.projects)
  )
    return false
  return Object.values(value.projects).every(
    (scope) =>
      record(scope) &&
      Object.entries(scope).every(([key, v]) =>
        key === 'mcpServers'
          ? hashMap(v)
          : PROJECT_LIST_KEYS.has(key)
            ? Array.isArray(v) && v.every(isHash)
            : PROJECT_APPROVAL_KEYS.has(key) && isHash(v)
      )
  )
}

/** Validate removal authority; the filesystem caller quarantines invalid sidecars and rebuilds. */
export function parseClaudeProvenance(value: unknown): ClaudeProvenanceFile {
  if (
    !record(value) ||
    value.version !== 1 ||
    !provenance(value.copied) ||
    Object.keys(value).some((key) => !['version', 'copied', 'pending'].includes(key))
  )
    throw new Error('Invalid Claude shared provenance')
  const pending = value.pending
  if (
    pending !== undefined &&
    (!record(pending) ||
      !isHash(pending.before) ||
      !isHash(pending.after) ||
      !provenance(pending.copied) ||
      Object.keys(pending).some((key) => !['before', 'after', 'copied'].includes(key)))
  )
    throw new Error('Invalid Claude shared provenance')
  return value as unknown as ClaudeProvenanceFile
}
