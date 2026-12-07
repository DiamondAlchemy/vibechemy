import { resolve } from 'node:path'
import { parsePosixCommand } from '@shared/launch/parsePosix'
import { posixShellQuote } from '@shared/launch/posix'
import type { LaunchSpec } from '@shared/launch/types'

/** Only the ordinary command goes through the legacy launch grammar. */
export function parsePaneLaunch(cwd: string, command: string, envFromFile?: Record<string, string>): LaunchSpec {
  const parsed = parsePosixCommand(`cd -- ${posixShellQuote(resolve(cwd))} && ${command}`)
  if (!parsed.ok) throw new Error(`Refused launch command: ${parsed.reason}`)
  return envFromFile ? { ...parsed.spec, envFromFile } : parsed.spec
}
