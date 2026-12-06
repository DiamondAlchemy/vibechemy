export const CLAUDE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Recover pre-migration panes from tmux's retained original command. Decode only the literal
 * shell syntax emitted by PresetRegistry; never execute a shell to expand it. Environment values
 * are discarded, and ambiguous/custom shell programs are refused rather than guessing a role. */
export function recoverClaudeLaunch(raw: string): { prefix: string[]; args: string[] } | null {
  if (raw.length > 256 * 1024) return null
  let command = raw.trim()
  // tmux serializes its single shell-command argv with C/JSON quoting when it contains spaces.
  if (command.startsWith('"')) {
    try {
      // tmux's quoted serialization also escapes shell metacharacters that JSON doesn't.
      // Strip only an odd final escape; preserve literal backslashes from JSON.stringify.
      const decoded = command.replace(
        /(\\+)([$`])/g,
        (_match, slashes: string, char: string) => (slashes.length % 2 ? slashes.slice(1) : slashes) + char
      )
      command = JSON.parse(decoded)
    } catch {
      return null
    }
    if (typeof command !== 'string') return null
  }
  const words: string[] = []
  let word = '',
    quote = '',
    started = false
  let hasCwdPrefix = false
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (quote === "'") {
      if (c === "'") quote = ''
      else word += c
      continue
    }
    if (quote === '"') {
      if (c === '"') {
        quote = ''
        continue
      }
      if (c === '$' || c === '`') return null
      if (c === '\\') {
        if (++i >= command.length) return null
        word += command[i]
      } else word += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      started = true
      continue
    }
    if (c === '\\') {
      if (++i >= command.length) return null
      word += command[i]
      started = true
      continue
    }
    if (c === '&' && command[i + 1] === '&' && !hasCwdPrefix) {
      if (started) words.push(word)
      // The tmux launch seam adds exactly one literal absolute-cwd guard. A legacy pane
      // rolled back before saving overrides still needs its role recovered on the next switch.
      if (words.length !== 3 || words[0] !== 'cd' || words[1] !== '--' || !words[2].startsWith('/')) return null
      words.length = 0
      word = ''
      started = false
      hasCwdPrefix = true
      i++
      continue
    }
    if (/[;$`|&<>()]/.test(c)) return null
    if (/\s/.test(c)) {
      if (started) words.push(word)
      word = ''
      started = false
    } else {
      word += c
      started = true
    }
  }
  if (quote) return null
  if (started) words.push(word)
  let i = words[0] === 'exec' ? 1 : 0
  while (words[i] === 'env') {
    i++
    while (i < words.length) {
      if (words[i] === '-u' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[i + 1] ?? '')) {
        i += 2
        continue
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) {
        i++
        continue
      }
      break
    }
  }
  if (words[i]?.split('/').pop() !== 'claude') return null
  return { prefix: words.slice(0, i + 1), args: claudeRoleArgs(words.slice(i + 1)) }
}

export function recoverClaudeLaunchArgs(raw: string): string[] | null {
  return recoverClaudeLaunch(raw)?.args ?? null
}

/** Preserve the role/model/permission args; conversation selection belongs to the pane. */
export function claudeRoleArgs(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (['--continue', '-c', '--fork-session'].includes(a)) continue
    if (['--session-id', '--resume', '-r'].includes(a)) {
      if (args[i + 1] && !args[i + 1].startsWith('-')) i++
      continue
    }
    if (/^--(?:session-id|resume|continue)=/.test(a)) continue
    out.push(a)
  }
  return out
}

export function claudeConversationArgs(args: string[], id: string | null, resume: boolean): string[] {
  if (id !== null && !CLAUDE_SESSION_UUID.test(id)) throw new Error('Invalid Claude conversation UUID')
  const role = claudeRoleArgs(args)
  // 2.1.287 rejects --session-id + --resume unless --fork-session is present. Never fork a switch.
  if (resume) return [...role, '--resume', ...(id ? [id] : [])]
  if (!id) throw new Error('A fresh Claude pane requires a conversation UUID')
  return [...role, '--session-id', id]
}

/** Account binding is the row's accountProfileId. Canonical role seeds keep even lead-only
 * roster accounts usable by workers, without creating new spawn chips or promoting a worker. */
export function switchPresetId(id: string, lead: boolean): string {
  return id.startsWith('profile-') ? (lead ? 'orchestrator' : 'claude-opus') : id
}

export function withoutAccountEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([k]) => !['CLAUDE_CONFIG_DIR', 'CLAUDE_SECURESTORAGE_CONFIG_DIR'].includes(k))
  )
}

export const CLAUDE_PICKER_NOTICE =
  'Vibechemy: the current conversation could not be verified. Choose this pane’s conversation in the resume picker; no conversation was selected automatically.'

/** Windows keeps a running pane on the account it started with until the relaunch in place is proven there. */
export const CLAUDE_SWITCH_WINDOWS_REFUSAL =
  'Switch account is not available on Windows yet. Start a new pane from the account’s chip.'

export interface SwitchAccountResult {
  ok: boolean
  sessionId?: string
  conversationId?: string | null
  picker?: boolean
  rolledBack?: boolean
  requiresConfirmation?: boolean
  message?: string
}

export function validateCustomClaudeArgs(args: string[]): void {
  if (args.some((a) => /^(?:--continue|-c|--resume|-r|--session-id|--fork-session)(?:=|$)/.test(a)))
    throw new Error(
      'Custom Claude chip conversation arguments are not supported. Remove continue, resume, session-id or fork-session; Vibechemy manages this pane’s conversation.'
    )
}

/** Only the CLI's exact footer in the bottom status region is authentication evidence.
 * Conversation prose and picker titles containing these words are not login status. */
export function hasClaudeSignedOutFooter(text: string): boolean {
  const tail = text.trimEnd().split(/\r?\n/).slice(-6)
  const at = tail.findIndex((line) => line.trim() === 'Not logged in · Run /login')
  // 2.1.289 paints the right-aligned footer immediately above the divider/input box.
  return (
    at >= 0 &&
    (at === tail.length - 1 || (/^[─━-]{3,}$/.test(tail[at + 1].trim()) && /^❯/.test(tail[at + 2]?.trim() ?? '')))
  )
}
