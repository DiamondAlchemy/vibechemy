import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { parseClaudeAccountEmail } from '@shared/sessions/accountBadge'

/**
 * Default-credential Claude login identity. Reads ONLY the
 * oauthAccount.emailAddress out of ~/.claude.json — never token material (macOS creds live in
 * the Keychain anyway; this file is config + identity). The watch is stat-gated so the ~15s
 * poll almost never re-parses the (potentially multi-MB) file.
 */

export function claudeJsonPath(): string {
  return join(homedir(), '.claude.json')
}

/** Fresh read of the current login identity. Any failure (missing file, bad JSON) → null. */
export function readClaudeAccountEmail(file: string = claudeJsonPath()): string | null {
  try {
    return parseClaudeAccountEmail(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export interface LoginWatchDeps {
  /** Cheap change fingerprint (mtime+size); null when the file is missing/unstatable. */
  stamp: () => string | null
  /** Full identity read — only called when the fingerprint moved. */
  read: () => string | null
}

export interface LoginTick {
  /** True when the login IDENTITY flipped (never on the first seed tick). */
  changed: boolean
  from: string | null
  to: string | null
}

function realDeps(file: string): LoginWatchDeps {
  return {
    stamp: () => {
      try {
        const s = statSync(file)
        return `${s.mtimeMs}:${s.size}`
      } catch {
        return null
      }
    },
    read: () => readClaudeAccountEmail(file)
  }
}

/**
 * Poll-driven login watch: `tick()` stats the file and re-reads the identity only when the
 * fingerprint moved; it reports `changed` only on a real identity flip (a token refresh that
 * rewrites the file with the same account stays silent). The first tick seeds the baseline and
 * never alarms. `current()` ticks first, so callers (spawn capture) always get stat-fresh truth.
 */
export class ClaudeLoginWatch {
  private lastStamp: string | null = null
  private email: string | null = null
  private seeded = false

  constructor(private deps: LoginWatchDeps = realDeps(claudeJsonPath())) {}

  current(): string | null {
    this.tick()
    return this.email
  }

  tick(): LoginTick {
    const stamp = this.deps.stamp()
    if (this.seeded && stamp !== null && stamp === this.lastStamp) {
      return { changed: false, from: this.email, to: this.email }
    }
    const next = stamp === null ? null : this.deps.read()
    const prev = this.email
    const first = !this.seeded
    this.lastStamp = stamp
    this.email = next
    this.seeded = true
    return { changed: !first && prev !== next, from: prev, to: next }
  }
}
