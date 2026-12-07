import { renderPosixProgram } from '@shared/launch/posix'
import { parsePaneLaunch } from './parsePaneLaunch'
import * as tmux from './tmux'

export * from './tmux'

function paneCommand(cwd: string, command: string, envFromFile?: Record<string, string>): string {
  if (!envFromFile || !Object.keys(envFromFile).length) return command
  return renderPosixProgram(parsePaneLaunch(cwd, command, envFromFile))
}

export function newDetachedSession(
  name: string,
  cwd: string,
  command: string,
  retainStartupOutput = false,
  envFromFile?: Record<string, string>
): Promise<void> {
  return tmux.newDetachedSession(name, cwd, paneCommand(cwd, command, envFromFile), retainStartupOutput)
}

export function respawnPane(
  paneId: string,
  cwd: string,
  command: string,
  envFromFile?: Record<string, string>
): Promise<void> {
  return tmux.respawnPane(paneId, cwd, paneCommand(cwd, command, envFromFile))
}
