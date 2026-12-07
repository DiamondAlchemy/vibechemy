import type { LaunchSpec } from './types'
import { hasWindowsRoot } from './windowsPath'

export class FileEnvError extends Error {
  readonly code = 'env-from-file'
  constructor(message: string) {
    super(message)
    this.name = 'FileEnvError'
  }
}

export const FILE_ENV_READ_PREFIX = 'Cannot read a nonempty file for '

export function fileEnvReadMessage(name: string, file: string): string {
  return `${FILE_ENV_READ_PREFIX}${name}: ${file}`
}

/** Check file references before they become shell names or enter the child's environment. */
export function fileEnvIssue(
  launch: Pick<LaunchSpec, 'envFromFile' | 'env' | 'unsetEnv'>,
  platform?: string,
  reserved: string[] = []
): string | undefined {
  if (!launch.envFromFile) return
  const windows = platform === 'win32'
  const key = (name: string): string => (windows ? name.toUpperCase() : name)
  const seen = new Set([...Object.keys(launch.env), ...launch.unsetEnv, ...reserved].map(key))
  for (const [name, file] of Object.entries(launch.envFromFile)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return 'A file-backed environment variable has an invalid name.'
    if (seen.has(key(name))) return `The launch specifies ${name} more than once.`
    seen.add(key(name))
    const absolute = (!windows && file.startsWith('/')) || ((windows || platform === undefined) && hasWindowsRoot(file))
    if (file.includes('\0') || !absolute) {
      return `Provide an absolute file path for ${name}.`
    }
  }
  return undefined
}
