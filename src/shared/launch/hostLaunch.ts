import type { HostLaunchResult, HostLaunchUnsupported, LaunchSpec } from './types'
import { launcherRefusalMessage, launcherStaticRefusal } from './windowsLauncher'
import { hasWindowsRoot, windowsBatchName } from './windowsPath'
import { fileEnvIssue } from './envFromFile'

export interface ToHostLaunchOptions {
  /** Target platform for platform-specific host checks (e.g. `'win32'`). Defaults to platform-neutral checks. */
  platform?: string
}

/**
 * Convert a `LaunchSpec` into the session host's `{ file, args, cwd, env, unsetEnv }`
 * shape (`src/shared/sessionhost/protocol.ts`: `Launch`), together with an explicit list
 * of every part of `spec` that the host schema or `terminalEnv` cannot carry faithfully.
 */
export function toHostLaunch(spec: LaunchSpec, options: ToHostLaunchOptions = {}): HostLaunchResult {
  const windows = options.platform === 'win32'
  const unsupported: HostLaunchUnsupported[] = []
  const fileIssue = fileEnvIssue(spec, options.platform, ['TERM'])
  if (fileIssue) unsupported.push({ field: 'envFromFile', reason: fileIssue })

  if (spec.notice !== undefined) {
    unsupported.push({
      field: 'notice',
      reason: 'Session host Launch has no pre-launch notice hook; the notice line is omitted.'
    })
  }

  if (spec.file.length === 0) {
    unsupported.push({
      field: 'file',
      reason: 'Session host protocol requires a non-empty executable name or path (file).'
    })
  } else {
    if (spec.file.includes('\0')) {
      unsupported.push({
        field: 'file',
        reason: 'Session host protocol rejects NUL bytes in launch strings (file).'
      })
    }
    // A `.cmd` or `.bat` named exactly is started by the host through the command interpreter.
    const batch = windows ? windowsBatchName(spec.file) : null
    if (batch === 'disguised') {
      unsupported.push({
        field: 'file',
        reason:
          'Windows session host refuses a .bat or .cmd file named with a stream, a trailing dot or space, or a trailing separator.'
      })
    } else if (batch === 'exact' && !spec.file.includes('\0') && !spec.args.some((arg) => arg.includes('\0'))) {
      // The host's own static rule, with its sentence, for a launcher named here. A bare name may
      // resolve to a native program, so the host alone judges it. A NUL is reported once, as the
      // protocol's own refusal, never again as a control character. The length is judged only for
      // a full path; a relative name is resolved by the host first.
      const refused = launcherStaticRefusal(spec.file, spec.args, hasWindowsRoot(spec.file))
      if (refused) unsupported.push({ field: refused.field, reason: launcherRefusalMessage(spec.file, refused.reason) })
    }
  }

  if (spec.cwd.length === 0) {
    unsupported.push({
      field: 'cwd',
      reason: 'Session host protocol requires a non-empty working directory (cwd).'
    })
  } else if (spec.cwd.includes('\0')) {
    unsupported.push({
      field: 'cwd',
      reason: 'Session host protocol rejects NUL bytes in launch strings (cwd).'
    })
  }

  for (let i = 0; i < spec.args.length; i++) {
    if (spec.args[i].includes('\0')) {
      unsupported.push({
        field: 'args',
        reason: `Session host protocol rejects NUL bytes in launch strings (args[${i}]).`
      })
    }
  }

  const seenUpperEnv = new Set<string>()
  for (const [k, v] of Object.entries(spec.env)) {
    if (k.length === 0 || k.includes('=')) {
      unsupported.push({
        field: 'env',
        reason: `Invalid environment variable name ${JSON.stringify(k)} (empty or contains "=").`
      })
    }
    if (k.includes('\0') || v.includes('\0')) {
      unsupported.push({
        field: 'env',
        reason: `Session host protocol rejects NUL bytes in launch strings (env[${JSON.stringify(k)}]).`
      })
    }
    const isTerm = windows ? k.toUpperCase() === 'TERM' : k === 'TERM'
    if (isTerm && v !== 'xterm-256color') {
      unsupported.push({
        field: 'env',
        reason: `Session host terminalEnv unconditionally sets TERM="xterm-256color" after applying env (requested ${k}=${JSON.stringify(v)}).`
      })
    }
    if (windows) {
      const upper = k.toUpperCase()
      if (seenUpperEnv.has(upper)) {
        unsupported.push({
          field: 'env',
          reason: `Windows environment names are case-insensitive; duplicate key ${JSON.stringify(k)} collapses in terminalEnv.`
        })
      }
      seenUpperEnv.add(upper)
    }
  }

  for (const name of spec.unsetEnv) {
    if (name.includes('\0')) {
      unsupported.push({
        field: 'unsetEnv',
        reason: `Session host protocol rejects NUL bytes in launch strings (unsetEnv entry ${JSON.stringify(name)}).`
      })
    }
    const isTerm = windows ? name.toUpperCase() === 'TERM' : name === 'TERM'
    if (isTerm) {
      unsupported.push({
        field: 'unsetEnv',
        reason: 'Session host terminalEnv unconditionally sets TERM="xterm-256color" after applying unsetEnv.'
      })
    }
  }

  return {
    launch: {
      file: spec.file,
      args: [...spec.args],
      cwd: spec.cwd,
      env: { ...spec.env },
      ...(spec.envFromFile && { envFromFile: { ...spec.envFromFile } }),
      unsetEnv: [...spec.unsetEnv]
    },
    unsupported
  }
}
