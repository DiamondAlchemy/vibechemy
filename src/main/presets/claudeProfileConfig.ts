import {
  mkdirSync,
  lstatSync,
  realpathSync,
  readFileSync,
  symlinkSync,
  readlinkSync,
  linkSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  readdirSync,
  rmSync,
  rmdirSync,
  openSync,
  fsyncSync,
  fstatSync,
  readSync,
  closeSync,
  type BigIntStats,
  type Stats
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, relative, isAbsolute, dirname, basename, posix, win32 } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { editConfigKey } from '@shared/agents/configJson'
import { removeIdentityFetchStamp } from '@shared/agents/identityRefresh'
import { parseClaudeAccountEmail } from '@shared/sessions/accountBadge'
import { isProfileId, isWindowsDeviceName } from '@shared/agents/profiles'
import type { ClaudeSignInState } from '@shared/agents/credsStatus'
import { claudeProfileFailure, ClaudeProfileRepairError } from '@shared/agents/claudeProfileFailure'
import {
  mergeTrackedClaudeConfig,
  trackedClaudeConfig,
  parseClaudeProvenance,
  type ClaudeProvenanceFile
} from '@shared/agents/claudeProvenance'

const SHARED_DIRECTORIES = [
  'projects',
  'skills',
  'plugins',
  'agents',
  'commands',
  'rules',
  'output-styles',
  'hooks',
  'file-history'
]
// history.jsonl stays private: retention/storage refuse file links; legacy purge replaces them.
// Rewind backups are session-keyed files beneath the shared file-history directory.
const SHARED_FILES = ['settings.json', 'settings.local.json', 'CLAUDE.md', 'keybindings.json']
// Windows shares none of the four files: a file link needs elevation or Developer Mode there. The account's own
// settings.json is seeded once with these keys, copied by value from the default and only with these types:
// without the second one, an account's first pane in bypass mode stops at Claude's warning dialog with "No, exit"
// selected.
const SEEDED_SETTINGS: Record<string, 'string' | 'boolean'> = {
  theme: 'string',
  skipDangerousModePermissionPrompt: 'boolean'
}
const SEED_SOURCE_LIMIT = 1024 * 1024
// The seed's own temp names, which a crash between publishing and cleanup can leave behind.
// Exactly the shape this code makes: randomUUID() gives a version 4 UUID, lowercase.
const SEED_TEMP = /^settings\.json\.vc-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/
// Claude 2.1.332 keeps a profile's sign-in in this file inside CLAUDE_SECURESTORAGE_CONFIG_DIR on Windows, where
// there is no keychain. Vibechemy checks that it exists and deletes it with the profile;
// it never opens, reads or copies it.
const SIGN_IN_FILE = '.credentials.json'

function stat(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

/** A refusal by the profile folder checks. The message is the one macOS and Linux always gave; the Windows purge
 * reports `code` and `reason` instead, which say what is wrong in words and hold no path. */
class ProfileFolderRefusal extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly reason: string
  ) {
    super(message)
  }
}

function directory(path: string, create: boolean, which = 'a profile folder'): boolean {
  if (create && !stat(path)) mkdirSync(path, { mode: 0o700 })
  const s = stat(path)
  if (!s) return false
  if (s.isSymbolicLink())
    throw new ProfileFolderRefusal(
      `Profile directory cannot be a symlink: ${path}`,
      'LINKED',
      `${which} is a symlink or junction where a real folder must be`
    )
  if (!s.isDirectory())
    throw new ProfileFolderRefusal(
      `Profile path is not a directory: ${path}`,
      'NOT_A_FOLDER',
      `${which} is not a folder`
    )
  return true
}

/** Paths are lexical here: secure-storage hashing MUST retain the original spelling. No I/O at
 * preset materialization; migration happens only when an actual pane is about to launch. */
export function profileLaunchEnv(baseDir: string, id: string): Record<string, string> {
  if (!isProfileId(id)) throw new ProfileFolderRefusal('Invalid profile id', 'INVALID_ID', 'invalid profile id')
  const creds = join(baseDir, 'profiles', id)
  return { CLAUDE_SECURESTORAGE_CONFIG_DIR: creds, CLAUDE_CONFIG_DIR: join(creds, 'config') }
}

function reservedName(id: string): ProfileFolderRefusal {
  return new ProfileFolderRefusal(
    `Invalid profile id: "${id}" is a reserved Windows device name`,
    'INVALID_ID',
    `invalid profile id: "${id}" is a reserved Windows device name`
  )
}

/** The .claude.json the CLI keeps for a login: the default one in the home folder, or the account's own under the
 * launch base. On Windows a reserved device name is refused here, before any file call, so no identity read or trust
 * write is ever made under it. */
export function claudeLoginConfigFile(
  baseDir: string,
  home: string,
  id: string | null,
  platform: NodeJS.Platform = process.platform
): string {
  if (!id) return join(home, '.claude.json')
  if (platform === 'win32' && isWindowsDeviceName(id)) throw reservedName(id)
  return join(baseDir, 'profiles', id, 'config', '.claude.json')
}

function checkedProfileDir(
  baseDir: string,
  id: string,
  create: boolean,
  platform: NodeJS.Platform = process.platform
): string | null {
  const dir = profileLaunchEnv(baseDir, id).CLAUDE_SECURESTORAGE_CONFIG_DIR
  if (platform === 'win32' && isWindowsDeviceName(id)) throw reservedName(id)
  // The base itself may be absent on a new install, but never accept a substituted symlink.
  if (create && !stat(baseDir)) mkdirSync(baseDir, { recursive: true, mode: 0o700 })
  const folders: [string, string][] = [
    [baseDir, 'the Vibechemy folder'],
    [join(baseDir, 'profiles'), 'the profiles folder'],
    [dir, "the account's folder"]
  ]
  for (const [path, which] of folders) if (!directory(path, create, which)) return null
  const rel = relative(realpathSync(join(baseDir, 'profiles')), realpathSync(dir))
  if (rel !== id)
    throw new ProfileFolderRefusal(
      'Profile directory escaped its managed parent',
      'ESCAPED',
      "the account's folder resolves outside the profiles folder"
    )
  return dir
}

export function profileCredsDir(baseDir: string, id: string): string {
  return checkedProfileDir(baseDir, id, true)!
}

function readConfig(file: string, isDefault = false): Record<string, unknown> {
  return readConfigText(file, isDefault).value
}

/** The bytes and their safely parsed value from ONE read, so an edit never re-parses a later read. */
function readConfigText(file: string, isDefault = false): { raw: string | null; value: Record<string, unknown> } {
  const s = stat(file)
  if (!s) return { raw: null, value: {} }
  if (s.isSymbolicLink() || !s.isFile() || s.nlink !== 1)
    throw new Error(`Refusing linked config (symlink or hardlink): ${file}`)
  // Keep actual I/O failures (notably EACCES/EPERM) distinct from invalid JSON.
  const raw = readFileSync(file, 'utf8')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    // Never echo parser fragments: MCP config may contain secrets.
    throw new ClaudeProfileRepairError(
      `${file} is not valid JSON. Fix it, or move it aside — Claude rebuilds it and re-fetches this profile's identity on its next request.` +
        (isDefault ? ' This affects every profile and every default pane.' : '')
    )
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid Claude config: ${file}`)
  return { raw, value: value as Record<string, unknown> }
}

/** Windows junction targets read back as given when the link was made (backslashes, original case, no prefix), and NTFS names ignore case, so Windows compares win32-normalised paths without case. */
function sameLinkTarget(config: string, stored: string, target: string, platform: NodeJS.Platform): boolean {
  if (platform !== 'win32') return resolve(config, stored) === resolve(target)
  return win32.resolve(config, stored).toLowerCase() === win32.resolve(target).toLowerCase()
}

/** The default settings.json parsed, or null. Absent, not a regular file, too large or not a JSON object: no seed and
 * no warning. A file that exists but cannot be read (EACCES, EIO): no seed and one warning. At most the limit plus one
 * byte is read from the open file, so a file that grows after it was opened still counts as too large. A leading
 * byte-order mark (Notepad, PowerShell 5.1) is dropped before parsing. */
function readSeedSource(file: string, warn: (message: string) => void): Record<string, unknown> | null {
  const unreadable = (err: unknown): void =>
    warn(
      `[claude-profile] Could not read the default settings.json (${(err as NodeJS.ErrnoException).code ?? 'ERROR'}); ` +
        "this account's settings.json was not seeded."
    )
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable(err)
    return null
  }
  try {
    if (!fstatSync(fd).isFile()) return null
    const buffer = Buffer.alloc(SEED_SOURCE_LIMIT + 1)
    let length = 0
    for (;;) {
      const n = readSync(fd, buffer, length, buffer.length - length, length)
      length += n
      if (n === 0 || length === buffer.length) break
    }
    if (length > SEED_SOURCE_LIMIT) return null
    let value: unknown
    try {
      value = JSON.parse(buffer.toString('utf8', 0, length).replace(/^\uFEFF/, ''))
    } catch {
      return null
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch (err) {
    unreadable(err)
    return null
  } finally {
    closeSync(fd)
  }
}

/** Windows only. Writes the account's own settings.json at most once: never when anything exists at that name. The
 * seed is written whole to a temp file and published with a hard link, which refuses an existing name, so neither a
 * file a running CLI created meanwhile nor half a seed can end up there. The seed never removes settings.json: if the
 * temp name cannot be removed after the link, both names stay, with one warning, and the sweep at the next launch
 * removes the temp name (as it removes one left by a crash). A failed seed is a warning: the launch goes on and the
 * next launch tries again. */
function seedSettings(config: string, home: string, warn: (message: string) => void): void {
  const code = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? 'ERROR'
  const unfinished = (err: unknown, outcome: string): void =>
    warn(`[claude-profile] Could not finish seeding this account's settings.json (${code(err)}); ${outcome}`)
  // Our own temp names only, unlinked and never followed; one that cannot go does not stop the others.
  let names: string[] = []
  try {
    names = readdirSync(config).filter((name) => SEED_TEMP.test(name))
  } catch (err) {
    warn(`[claude-profile] Could not list this account's config folder for leftover seed files (${code(err)}).`)
  }
  for (const name of names)
    try {
      unlinkSync(join(config, name))
    } catch (err) {
      if (code(err) !== 'ENOENT')
        warn(`[claude-profile] Could not remove a leftover seed file in this account's config folder (${code(err)}).`)
    }
  const file = join(config, 'settings.json')
  let temporary: string | null = null
  let published = false
  try {
    if (stat(file)) return
    const source = readSeedSource(join(home, '.claude', 'settings.json'), warn)
    if (!source) return
    const seed = Object.fromEntries(
      Object.entries(SEEDED_SETTINGS)
        .filter(([key, type]) => Object.hasOwn(source, key) && typeof source[key] === type)
        .map(([key]) => [key, source[key]])
    )
    if (Object.keys(seed).length === 0) return
    temporary = `${file}.vc-${randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(seed, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    try {
      linkSync(temporary, file)
      published = true
    } catch (err) {
      if (code(err) !== 'EEXIST') throw err
    }
  } catch (err) {
    warn(
      `[claude-profile] Could not seed this account's settings.json (${code(err)}); ` +
        'its first pane may ask about bypass mode. The next launch tries again.'
    )
  } finally {
    if (temporary)
      try {
        unlinkSync(temporary)
      } catch (err) {
        // Nothing is rolled back: settings.json may be a file a pane saved since. The next launch's sweep removes the
        // temp name; a temp name that is already gone leaves nothing to do.
        if (code(err) !== 'ENOENT')
          unfinished(
            err,
            published
              ? 'the next launch removes the leftover temp file; until then settings.json may have a second name.'
              : 'the next launch removes the leftover temp file.'
          )
      }
  }
}

function share(config: string, home: string, warn: (message: string) => void, platform: NodeJS.Platform): void {
  // The only default-side writes: mkdir of absent shared directories. Establish the link before
  // a profile's first /agents, /commands or rewind write can create a permanently private copy.
  mkdirSync(join(home, '.claude'), { recursive: true, mode: 0o700 })
  // Windows: the directories become junctions, the only directory link at the app's own rights.
  const windows = platform === 'win32'
  for (const name of [...SHARED_DIRECTORIES, ...(windows ? [] : SHARED_FILES)]) {
    let target = join(home, '.claude', name)
    let source = stat(target)
    if (!source && SHARED_DIRECTORIES.includes(name)) {
      try {
        mkdirSync(target, { mode: 0o700 })
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      source = stat(target)
    }
    if (!source) {
      // Windows: never launch quietly with fewer than nine junctions; the next launch tries again.
      if (windows)
        throw new Error(`The shared folder ${name} vanished from the default Claude folder while it was linked`)
      continue
    }
    // Windows: a junction to a file cannot work, so a shared name that is not a folder is not linked.
    let folder = source.isDirectory()
    // Claude's atomic writer follows one file symlink before rename. Avoid a two-link chain
    // replacing the operator's dotfile symlink instead of writing its final target.
    if (source.isSymbolicLink()) {
      try {
        const final = realpathSync(target)
        if (SHARED_FILES.includes(name)) target = final
        else if (windows) folder = lstatSync(final).isDirectory()
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
        warn(`[claude-profile] Skipped dangling shared link: ${target}. Repair its target to restore sharing.`)
        continue
      }
    }
    if (windows && !folder) {
      warn(
        `[claude-profile] Not shared: ${name} in the default Claude folder is not a folder. Make it a folder to share it.`
      )
      continue
    }
    const link = join(config, name)
    const existing = stat(link)
    if (!existing) {
      if (windows) symlinkSync(target, link, 'junction')
      else symlinkSync(target, link)
      continue
    }
    if (existing.isSymbolicLink() && sameLinkTarget(config, readlinkSync(link), target, platform)) continue
    warn(`[claude-profile] Shared entry diverged; preserved ${link}. Reconcile it with ${target} to restore sharing.`)
  }
  if (windows) seedSettings(config, home, warn)
}

/** Reclaim at most once, with three times the CLI's 10-second stale threshold. A live CLI
 * refreshes mtime every ~5 seconds. Only rmdir the same, still-stale EMPTY directory. */
function reclaimStaleLock(lock: string): boolean {
  const stale = (s: ReturnType<typeof stat>): boolean =>
    !!s && s.isDirectory() && !s.isSymbolicLink() && Date.now() - s.mtimeMs > 30000
  const before = stat(lock)
  if (!before || !stale(before)) return false
  const checked = stat(lock)
  if (
    !checked ||
    !stale(checked) ||
    checked.ino !== before.ino ||
    checked.dev !== before.dev ||
    checked.mtimeMs !== before.mtimeMs
  )
    return false
  try {
    rmdirSync(lock)
    return true
  } catch (err) {
    // A changed/nonempty entry is not ours to delete. Continue bounded contention handling.
    if (['ENOENT', 'ENOTEMPTY', 'EEXIST', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) return false
    throw err
  }
}

/** Canonical object order makes hashes insensitive to a CLI reordering JSON keys. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, canonical(item)])
    )
  return value
}
function hashConfigValue(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonical(value)))
    .digest('hex')
}
function writeAtomicConfig(
  file: string,
  value: unknown,
  assertCustody: () => void,
  raw = false,
  platform: NodeJS.Platform = process.platform
): void {
  const temporary = `${file}.vc-${randomUUID()}.tmp`
  try {
    writeFileSync(temporary, raw ? String(value) : JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    // Windows FlushFileBuffers needs write access; a read-only handle fails the fsync with EPERM.
    const fd = openSync(temporary, platform === 'win32' ? 'r+' : 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    assertCustody()
    renameSync(temporary, file)
    // Make the journal/config rename durable before publishing the following file.
    // Node cannot open directory handles this way on Windows; file fsync + rename still apply.
    if (platform !== 'win32') {
      const parent = openSync(dirname(file), 'r')
      try {
        fsyncSync(parent)
      } finally {
        closeSync(parent)
      }
    }
  } finally {
    if (stat(temporary)) unlinkSync(temporary)
  }
}

/** Provenance is disposable removal authority, never a prerequisite for a profile launch.
 * All recovery mutations hold the config lock. lstat/unlink/rename never traverse link targets. */
function readProvenance(
  file: string,
  warn: (message: string) => void,
  assertCustody: () => void
): ClaudeProvenanceFile | undefined {
  const entry = stat(file)
  if (!entry) return undefined
  if (entry.isDirectory())
    throw new Error(`Provenance path is a directory: ${file}. Move or delete that directory and retry.`)
  if (entry.isSymbolicLink() || entry.nlink !== 1) {
    assertCustody()
    unlinkSync(file)
    warn(`[claude-profile] Removed linked provenance name: ${file}. Rebuilding without removal authority.`)
    return undefined
  }
  try {
    return parseClaudeProvenance(readConfig(file))
  } catch {
    // Do not log parser output or file contents: a damaged file may contain arbitrary values.
    let timestamp = Date.now()
    while (stat(`${file}.invalid-${timestamp}`)) timestamp++
    const archived = `${file}.invalid-${timestamp}`
    assertCustody()
    renameSync(file, archived)
    const prefix = `${basename(file)}.invalid-`
    const preserved: string[] = []
    const archives = readdirSync(dirname(file))
      .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
      .sort((a, b) => Number(b.slice(prefix.length)) - Number(a.slice(prefix.length)))
      .filter((name) => {
        const path = join(dirname(file), name)
        const entry = stat(path)
        if (!entry) return false
        if (entry.isFile() && entry.nlink === 1) return true
        preserved.push(path)
        return false
      })
    for (const name of archives.slice(3)) {
      assertCustody()
      unlinkSync(join(dirname(file), name))
    }
    warn(
      `[claude-profile] Invalid or unreadable provenance: ${file}. Saved as ${archived}; rebuilding without removal authority.` +
        (preserved.length ? ` Left linked or non-regular archive entries untouched: ${preserved.join(', ')}.` : '')
    )
    return undefined
  }
}

/** Same atomic mkdir lock as Claude 2.1.287; never fall back to an unlocked write.
 * Read/merge/publish is synchronous, with no await or callbacks while holding the lock.
 * CLI stale threshold is 10s; abort if our critical section exceeded 5s or custody changed. */
async function updateConfig(
  file: string,
  defaults: string | null | { trustKey: string },
  timeoutMs: number,
  warn: (message: string) => void,
  platform: NodeJS.Platform = process.platform
): Promise<'unchanged' | 'updated' | 'missing'> {
  const lock = `${file}.lock`
  const deadline = Date.now() + timeoutMs
  let reclaimed = false
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 })
      break
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      if (!reclaimed && reclaimStaleLock(lock)) {
        reclaimed = true
        warn(`[claude-profile] Reclaimed stale config lock: ${lock}`)
        continue // one immediate acquisition retry; never reclaim a second lock in this call
      }
      if (Date.now() >= deadline)
        throw new ClaudeProfileRepairError(
          `Another Claude process is writing ${file}. Retry in a moment; a lock left by a crashed process clears itself after about 30 seconds.`
        )
      await new Promise<void>((done) => setTimeout(done, Math.min(25, timeoutMs)))
    }
  }
  const custodyLost = (): Error => new Error(`Claude profile config lock custody lost: ${lock}`)
  let owned: Stats
  try {
    owned = lstatSync(lock)
    if (!owned.isDirectory() || owned.isSymbolicLink()) throw custodyLost()
  } catch {
    throw custodyLost()
  }
  const start = Date.now()
  const stillOwned = (): boolean => {
    const now = stat(lock)
    return !!now && now.isDirectory() && now.ino === owned.ino && now.dev === owned.dev && now.mtimeMs === owned.mtimeMs
  }
  const assertCustody = (): void => {
    if (!stillOwned() || Date.now() - start >= 5000) throw custodyLost()
  }
  try {
    const { raw, value: current } = readConfigText(file)
    if (typeof defaults !== 'string') {
      // Leave initial config creation/onboarding to Claude. In particular, Default must not
      // get a projects-only file just because a pane carried folder trust to it.
      if (raw === null) return 'missing'
      const next =
        defaults === null
          ? removeIdentityFetchStamp(raw)
          : editConfigKey(raw, ['projects', defaults.trustKey, 'hasTrustDialogAccepted'], true)
      if (next !== raw) writeAtomicConfig(file, next, assertCustody, true, platform)
      assertCustody()
      return next === raw ? 'unchanged' : 'updated'
    }
    const provenanceFile = join(dirname(file), '.vc-shared-provenance.json')
    let stored = readProvenance(provenanceFile, warn, assertCustody)
    let previous = stored?.copied
    if (stored?.pending) {
      const observed = hashConfigValue(trackedClaudeConfig(current))
      if (observed === stored.pending.after) previous = stored.pending.copied
      else if (observed !== stored.pending.before) {
        // A live CLI may edit tracked scopes after an interrupted Vibechemy publication. Neither
        // snapshot can authorize deletion now; safely merge and establish fresh provenance.
        stored = undefined
        previous = undefined
        warn(
          `[claude-profile] Discarded mismatched pending provenance: ${provenanceFile}. Rebuilding without removal authority.`
        )
      }
    }
    const { config: next, copied } = mergeTrackedClaudeConfig(
      current,
      readConfig(defaults, true),
      previous,
      hashConfigValue
    )
    const finalized: ClaudeProvenanceFile = { version: 1, copied }
    if (JSON.stringify(current) !== JSON.stringify(next)) {
      // Two files cannot be renamed atomically together. Publish a hash-only journal first,
      // then the config, then final provenance. Recovery identifies which config was published.
      // Neither the journal nor its temp files contain MCP definitions/credentials/array values.
      const pending: ClaudeProvenanceFile = {
        version: 1,
        copied: previous ?? { mcpServers: {}, projects: {} },
        pending: {
          before: hashConfigValue(trackedClaudeConfig(current)),
          after: hashConfigValue(trackedClaudeConfig(next)),
          copied
        }
      }
      writeAtomicConfig(provenanceFile, pending, assertCustody, false, platform)
      writeAtomicConfig(file, next, assertCustody, false, platform)
    }
    if (JSON.stringify(stored) !== JSON.stringify(finalized) || JSON.stringify(current) !== JSON.stringify(next))
      writeAtomicConfig(provenanceFile, finalized, assertCustody, false, platform)
    assertCustody()
    return JSON.stringify(current) === JSON.stringify(next) ? 'unchanged' : 'updated'
  } finally {
    if (stillOwned()) rmdirSync(lock)
  }
}

export async function prepareClaudeProfile(
  baseDir: string,
  id: string,
  options: {
    label?: string
    home?: string
    warn?: (message: string) => void
    lockTimeoutMs?: number
    platform?: NodeJS.Platform
  } = {}
): Promise<Record<string, string>> {
  try {
    const env = profileLaunchEnv(baseDir, id)
    const platform = options.platform ?? process.platform
    checkedProfileDir(baseDir, id, true, platform)
    directory(env.CLAUDE_CONFIG_DIR, true)
    const home = options.home ?? homedir()
    share(env.CLAUDE_CONFIG_DIR, home, options.warn ?? console.warn, platform)
    await updateConfig(
      join(env.CLAUDE_CONFIG_DIR, '.claude.json'),
      join(home, '.claude.json'),
      options.lockTimeoutMs ?? 5000,
      options.warn ?? console.warn,
      platform
    )
    return env
  } catch (error) {
    throw claudeProfileFailure(id, error, options.label)
  }
}

/** Why a Windows purge stopped: the entry, relative to the profile folder ('.' for the folder itself or a folder
 * above it), and an error code. Never an absolute path, never anything read from a file. */
export class ClaudeProfilePurgeError extends Error {
  constructor(
    readonly entry: string,
    readonly code: string,
    /** What is wrong, in words, when the purge refused on its own check (no path); absent for a file system error. */
    readonly reason?: string
  ) {
    super(`Profile purge stopped at ${entry} (${code})${reason ? `: ${reason}` : ''}`)
  }
}

const PURGE_STOPS: Record<string, string> = {
  CHANGED: 'the folder changed while it was being removed (a link or another folder took its place)',
  OTHER_VOLUME: 'the folder is on another volume'
}
function purgeStop(code: keyof typeof PURGE_STOPS): Error {
  return new ProfileFolderRefusal(code, code, PURGE_STOPS[code])
}

/** Windows only. Holds a folder's identity from one lstat: the returned check stops the purge when the name now holds
 * a link, another folder (another ino) or a folder on another volume than the profile's. Node has no delete relative
 * to an open folder handle, so a swap in the instant between this check and the next call remains possible. */
function holdFolder(path: string, held: BigIntStats, dev: bigint): () => void {
  if (held.isSymbolicLink() || !held.isDirectory()) throw purgeStop('CHANGED')
  if (held.dev !== dev) throw purgeStop('OTHER_VOLUME')
  return () => {
    let now: BigIntStats
    try {
      now = lstatSync(path, { bigint: true })
    } catch (err) {
      // A folder that is gone has changed; any other failure keeps its own code (EACCES, EIO).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw purgeStop('CHANGED')
      throw err
    }
    if (now.isSymbolicLink() || !now.isDirectory() || now.ino !== held.ino || now.dev !== held.dev)
      throw purgeStop('CHANGED')
  }
}

/** Windows only. Node 22.22.1's recursive rm answers a failed unlink (EPERM) with a stat that FOLLOWS a junction
 * and then empties the junction's target, the operator's shared folder. This walk never follows: a link is
 * unlinked, a folder is emptied and removed, a file is unlinked, and the first error stops the purge. No stat,
 * no chmod, no retry. Each folder entered is held (holdFolder) and checked before every child it removes and before
 * its own removal; a folder on another volume (a volume mounted in a folder) is never entered. An entry that is
 * already gone is skipped. `visit` names the entry being removed, for the error. */
function removeWithoutFollowing(path: string, dev: bigint, visit: (path: string) => void): void {
  visit(path)
  let entry: BigIntStats
  try {
    entry = lstatSync(path, { bigint: true })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw err
  }
  try {
    if (entry.isSymbolicLink()) unlinkSync(path)
    else if (entry.isDirectory()) {
      const unchanged = holdFolder(path, entry, dev)
      for (const name of readdirSync(path)) {
        // A failed check names the folder being checked, not the child last removed.
        visit(path)
        unchanged()
        removeWithoutFollowing(join(path, name), dev, visit)
      }
      visit(path)
      unchanged()
      rmdirSync(path)
    } else unlinkSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
}

/** Delete only validated children strictly inside this profile. Node's recursive rm unlinks
 * symlinks, including nested links, without following them. Never recursively remove a root
 * handed to us by a caller, and never resolve a child symlink to its shared target.
 * On Windows every failure is a ClaudeProfilePurgeError naming the entry relative to the profile folder. */
export function purgeClaudeProfile(baseDir: string, id: string, platform: NodeJS.Platform = process.platform): void {
  const windows = platform === 'win32'
  // A reserved device name can never have been a folder (preparation refuses it): nothing to delete.
  if (windows && isWindowsDeviceName(id)) return
  let root = ''
  let current = ''
  try {
    const dir = checkedProfileDir(baseDir, id, false, platform)
    if (!dir) return
    root = realpathSync(dir)
    // Windows: the profile folder is held like every folder the walk enters, on the volume of the profiles folder.
    let dev = 0n
    let unchanged = (): void => {}
    if (windows) {
      dev = lstatSync(join(root, '..'), { bigint: true }).dev
      unchanged = holdFolder(root, lstatSync(root, { bigint: true }), dev)
    }
    const names = readdirSync(root)
    // Windows: the sign-in file goes first, so a purge stopped later (a file held open by a running pane) still
    // leaves no sign-in behind for an account removed from the roster.
    const signIn = (n: string): boolean => n.toLowerCase() === SIGN_IN_FILE
    const ordered = windows ? [...names.filter(signIn), ...names.filter((n) => !signIn(n))] : names
    for (const name of ordered) {
      const child = join(root, name)
      current = child
      const rel = relative(root, child)
      if (!rel || rel.startsWith('..') || isAbsolute(rel))
        throw new ProfileFolderRefusal(
          'Refusing purge outside profile directory',
          'OUTSIDE',
          "an entry resolves outside the account's folder"
        )
      // Revalidate the parent immediately before each synchronous removal. A failed check names the folder itself.
      current = root
      unchanged()
      if (realpathSync(dir) !== root || lstatSync(dir).isSymbolicLink())
        throw new ProfileFolderRefusal(
          'Profile directory changed during purge',
          'CHANGED',
          "the account's folder changed while it was being removed"
        )
      current = child
      let entry: Stats
      try {
        entry = lstatSync(child)
      } catch (err) {
        // Windows: an entry a running pane removed after the listing is already gone.
        if (windows && (err as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw err
      }
      if (entry.isSymbolicLink())
        try {
          unlinkSync(child)
        } catch (err) {
          // Windows: a link that vanished before its unlink is already gone.
          if (!(windows && (err as NodeJS.ErrnoException).code === 'ENOENT')) throw err
        }
      else if (windows) removeWithoutFollowing(child, dev, (path) => (current = path))
      else rmSync(child, { recursive: true, force: true })
    }
    current = root
    unchanged()
    rmdirSync(root)
  } catch (err) {
    if (!windows) throw err
    const entry = (root && current && relative(root, current)) || '.'
    // The purge's own refusals keep their reason in words; a file system error keeps its code.
    if (err instanceof ProfileFolderRefusal) throw new ClaudeProfilePurgeError(entry, err.code, err.reason)
    throw new ClaudeProfilePurgeError(entry, (err as NodeJS.ErrnoException).code ?? 'REFUSED')
  }
}

/** Windows sign-in presence for the account roster: a regular file with one name at <store>\.credentials.json.
 * Existence only (lstat), never opened. A link, a folder, a file with another name (a hard link) or any failed check
 * reads 'unknown'; no profile folder reads signed out. */
export function claudeProfileSignIn(
  baseDir: string,
  id: string,
  platform: NodeJS.Platform = process.platform
): ClaudeSignInState {
  try {
    const dir = checkedProfileDir(baseDir, id, false, platform)
    if (!dir) return 'signed-out'
    const entry = stat(join(dir, SIGN_IN_FILE))
    if (!entry) return 'signed-out'
    return entry.isFile() && entry.nlink === 1 ? 'signed-in' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Identity only. Never creates/migrates a profile during a badge/status read. */
export function readClaudeProfileEmail(baseDir: string, id: string): string | null {
  try {
    const dir = checkedProfileDir(baseDir, id, false)
    if (!dir || !directory(join(dir, 'config'), false)) return null
    const file = join(dir, 'config', '.claude.json')
    const s = stat(file)
    if (!s || !s.isFile() || s.isSymbolicLink() || s.nlink !== 1) return null
    return parseClaudeAccountEmail(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** Request the CLI's own identity fetch at the next launch. Same CLI lock and atomic writer;
 * deletes only the fetch timestamp, never account/token material or profile settings. */
export async function refreshClaudeIdentity(
  file: string,
  options: { lockTimeoutMs?: number; warn?: (message: string) => void } = {}
): Promise<number> {
  await updateConfig(file, null, options.lockTimeoutMs ?? 5000, options.warn ?? console.warn)
  return Date.now()
}

/** A drive root or a UNC share; Node also calls `\work` absolute, but Windows resolves it against the current drive. */
const WINDOWS_ROOTED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/

/**
 * The `projects` key Claude Code reads a folder's trust from. On Windows the launch starts Claude in
 * win32.resolve(cwd), and Claude 2.1.332 keys that with forward slashes, drive letter case as given:
 * `C:\work\repo\` is `C:/work/repo`, `\\host\C$\repo` is `//host/C$/repo`.
 */
export function claudeProjectKey(cwd: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? win32.resolve(cwd).replace(/\\/g, '/') : cwd
}

/** Record cwd trust for an opening prompt or carry a running pane's trust to its target login. Same CLI lock,
 * custody checks and atomic writer; only this one monotonic boolean can change.
 * Returns whether the target lacked trust and needs a post-launch dialog check. */
export async function trustClaudeFolder(
  file: string,
  cwd: string,
  options: { lockTimeoutMs?: number; warn?: (message: string) => void; platform?: NodeJS.Platform } = {}
): Promise<boolean> {
  const platform = options.platform ?? process.platform
  if (!(platform === 'win32' ? WINDOWS_ROOTED.test(cwd) : posix.isAbsolute(cwd)))
    throw new Error('Folder trust requires an absolute cwd')
  const warn = options.warn ?? console.warn
  const trustKey = claudeProjectKey(cwd, platform)
  const result = await updateConfig(file, { trustKey }, options.lockTimeoutMs ?? 1000, warn, platform)
  if (result === 'missing')
    warn(`[claude-profile] Folder trust config is missing: ${file}. Checking the launch dialog instead.`)
  return result !== 'unchanged'
}
