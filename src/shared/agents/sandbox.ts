export type SandboxLevel = 'read-only' | 'workspace-write' | 'full'

export interface SandboxApplication {
  args: string[]
  applied: boolean
  note?: string
}

/** Remove boolean flags and `flag value` / `flag=value` options owned by this seam. */
function stripFlags(args: string[], valueFlags: string[], booleanFlags: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (booleanFlags.includes(arg) || booleanFlags.some((flag) => arg.startsWith(`${flag}=`))) continue
    if (valueFlags.includes(arg)) {
      if (i + 1 < args.length) i++
      continue
    }
    if (valueFlags.some((flag) => arg.startsWith(`${flag}=`))) continue
    out.push(arg)
  }
  return out
}

function unenforceable(command: string, args: string[], note: string): SandboxApplication {
  return { args, applied: false, note: `${command}: ${note}` }
}

function hasBooleanFlag(args: string[], flags: string[]): boolean {
  return args.some((arg) => flags.includes(arg) || flags.some((flag) => arg === `${flag}=true` || arg === `${flag}=1`))
}

function hasFlagValue(args: string[], flags: string[], value: string): boolean {
  for (let i = 0; i < args.length; i++) {
    if (flags.includes(args[i]) && args[i + 1] === value) return true
    if (flags.some((flag) => args[i] === `${flag}=${value}`)) return true
  }
  return false
}

/**
 * Whether a preset's own argv deliberately opts into the CLI's full-access /
 * auto-approve mode. Used only as a default signal: an explicit spawn sandbox or
 * Preset.sandbox still wins.
 */
export function presetRequestsFullAccess(command: string, args: string[]): boolean {
  switch (command) {
    case 'codex':
      return (
        hasBooleanFlag(args, ['--dangerously-bypass-approvals-and-sandbox']) ||
        hasFlagValue(args, ['-s', '--sandbox'], 'danger-full-access')
      )
    case 'cursor-agent':
      return hasBooleanFlag(args, ['-f', '--force', '--yolo'])
    case 'claude':
      return hasBooleanFlag(args, ['--dangerously-skip-permissions'])
    case 'grok':
      return hasBooleanFlag(args, ['--always-approve'])
    case 'opencode':
      return hasBooleanFlag(args, ['--auto'])
    case 'kimi':
      return hasBooleanFlag(args, ['-y', '--yolo', '--auto'])
    default:
      return false
  }
}

/**
 * Rewrite a preset's argv to request a sandbox / permission level from its CLI.
 * Unknown CLIs stay unchanged and report why no policy was applied.
 *
 * Kimi and OpenCode have approval gates, not read-only sandboxes. Their read-only
 * mappings remove auto-approval, but deliberately report applied:false so callers
 * never mistake an approval prompt for confinement.
 */
export function applySandboxToArgs(command: string, args: string[], level: SandboxLevel): SandboxApplication {
  switch (command) {
    case 'codex': {
      const requestedDangerFullAccess = hasFlagValue(args, ['-s', '--sandbox'], 'danger-full-access')
      const base = stripFlags(
        args,
        ['-s', '--sandbox'],
        level === 'full' ? [] : ['--dangerously-bypass-approvals-and-sandbox']
      )
      if (level === 'full') {
        return {
          args: requestedDangerFullAccess ? [...base, '-s', 'danger-full-access'] : base,
          applied: true
        }
      }
      return { args: [...base, '-s', level], applied: true }
    }
    case 'cursor-agent': {
      const base = stripFlags(args, ['--sandbox'], ['-f', '--force', '--yolo'])
      return level === 'full'
        ? { args: [...base, '--force'], applied: true }
        : { args: [...base, '--sandbox', 'enabled'], applied: true }
    }
    case 'claude': {
      const base = stripFlags(
        args,
        ['--permission-mode', '--disallowedTools', '--disallowed-tools'],
        ['--dangerously-skip-permissions']
      )
      if (level === 'read-only') {
        return {
          args: [...base, '--permission-mode', 'manual', '--disallowedTools', 'Write,Edit'],
          applied: true
        }
      }
      if (level === 'full') return { args: [...base, '--dangerously-skip-permissions'], applied: true }
      return { args: base, applied: true }
    }
    case 'grok': {
      const base = stripFlags(args, ['--permission-mode', '--sandbox'], ['--always-approve'])
      if (level === 'read-only') return { args: [...base, '--permission-mode', 'plan'], applied: true }
      if (level === 'full') return { args: [...base, '--always-approve'], applied: true }
      return { args: base, applied: true }
    }
    case 'opencode': {
      const base = stripFlags(args, [], ['--auto'])
      if (level === 'full') return { args: [...base, '--auto'], applied: true }
      if (level === 'read-only') {
        return unenforceable(
          command,
          base,
          'read-only cannot be enforced; --auto was removed and the approval gate remains enabled'
        )
      }
      return { args: base, applied: true }
    }
    case 'kimi': {
      const base = stripFlags(
        args,
        [],
        level === 'full' ? ['-y', '--yolo', '--auto', '--plan'] : ['-y', '--yolo', '--auto']
      )
      if (level === 'full') return { args: [...base, '--yolo'], applied: true }
      if (level === 'read-only') {
        return unenforceable(
          command,
          base,
          'read-only cannot be enforced; auto-approval flags were removed and the approval gate remains enabled'
        )
      }
      return { args: base, applied: true }
    }
    default:
      return unenforceable(command, [...args], `sandbox level "${level}" is unsupported for this command`)
  }
}
