/** Shared marker survives IPC's Error/string boundary and takes precedence over generic errno. */
export function isClaudeProfileFailure(text: string): boolean {
  return /Claude profile "(?:[^"\\]|\\.)*"(?: \([a-z0-9-]+\))? could not be prepared:/.test(text)
}

/** A path-specific message that already includes its complete repair instructions. */
export class ClaudeProfileRepairError extends Error {}

/** A write of the account list refused before anything was saved or deleted: an invalid list on every platform, or on
 * Windows a removal that cannot go ahead. The message says what is wrong and what to do. */
export class ClaudeAccountRemovalRefused extends Error {}

/** Both direct preparation and the session hook use this boundary; never wrap twice. */
export function claudeProfileFailure(id: string, error: unknown, label?: string): Error {
  const reason = error instanceof Error ? error.message : String(error)
  if (isClaudeProfileFailure(reason)) return error instanceof Error ? error : new Error(reason)
  let action = 'Check the profile configuration path and permissions, then retry.'
  if (/ENOSPC|no space left on device/i.test(reason)) action = 'Free disk space and retry.'
  else if (/lock (?:busy|custody lost)/i.test(reason)) action = 'Retry after the other config writer finishes.'
  else if (/Unknown Claude profile|Invalid profile id/.test(reason))
    action = 'Select an existing Claude profile in Settings → Agents and retry.'
  else if (/requires the Claude CLI/.test(reason)) action = 'Choose a Claude CLI preset and retry.'
  // A path-specific remedy (notably the sidecar-directory refusal) already supplies the action.
  const detail =
    error instanceof ClaudeProfileRepairError || /retry\.$/i.test(reason)
      ? reason
      : `${reason.replace(/\.$/, '')}. ${action}`
  const name = label?.trim() ? `${JSON.stringify(label)} (${id})` : JSON.stringify(id)
  return new Error(`Claude profile ${name} could not be prepared: ${detail}`)
}
