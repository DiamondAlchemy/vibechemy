/**
 * Single indirection seam for the active session backend (`TmuxApi`).
 *
 * Defaults to the POSIX adapter over tmux on macOS and Linux
 * unless `setSessionBackend(api)` is called at boot (Windows, or dev with
 * `MC_SESSION_BACKEND=host`).
 *
 * Each forwarder resolves the active backend at call time.
 */
import { SUBMIT_DELAY_MS } from '@shared/terminal/deliverText'
import * as posix from './posixBackend'

export type { InputPaneCensus, LiveCensus } from './tmux'
export { SUBMIT_DELAY_MS }
export type SessionBackend = typeof posix

let active: SessionBackend = posix

export function getSessionBackend(): SessionBackend {
  return active
}

export function setSessionBackend(api: SessionBackend): void {
  active = api
}

export function resetSessionBackend(): void {
  active = posix
}

export const tmuxSocket: SessionBackend['tmuxSocket'] = (...args) => active.tmuxSocket(...args)
export const setTmuxSocket: SessionBackend['setTmuxSocket'] = (...args) => active.setTmuxSocket(...args)
export const hasTmux: SessionBackend['hasTmux'] = (...args) => active.hasTmux(...args)
export const configureServer: SessionBackend['configureServer'] = (...args) => active.configureServer(...args)
export const newDetachedSession: SessionBackend['newDetachedSession'] = (...args) => active.newDetachedSession(...args)
export const releaseStartupOutput: SessionBackend['releaseStartupOutput'] = (...args) =>
  active.releaseStartupOutput(...args)
export const paneIdentity: SessionBackend['paneIdentity'] = (...args) => active.paneIdentity(...args)
export const paneStartCommand: SessionBackend['paneStartCommand'] = (...args) => active.paneStartCommand(...args)
export const respawnPane: SessionBackend['respawnPane'] = (...args) => active.respawnPane(...args)
export const hasSession: SessionBackend['hasSession'] = (...args) => active.hasSession(...args)
export const killSession: SessionBackend['killSession'] = (...args) => active.killSession(...args)
export const pasteText: SessionBackend['pasteText'] = (...args) => active.pasteText(...args)
export const sendKeys: SessionBackend['sendKeys'] = (...args) => active.sendKeys(...args)
export const isPaneLive: SessionBackend['isPaneLive'] = (...args) => active.isPaneLive(...args)
export const sendKeysNoEnter: SessionBackend['sendKeysNoEnter'] = (...args) => active.sendKeysNoEnter(...args)
export const sendKey: SessionBackend['sendKey'] = (...args) => active.sendKey(...args)
export const capturePane: SessionBackend['capturePane'] = (...args) => active.capturePane(...args)
export const cancelCopyMode: SessionBackend['cancelCopyMode'] = (...args) => active.cancelCopyMode(...args)
export const listSessions: SessionBackend['listSessions'] = (...args) => active.listSessions(...args)
export const listInputPanes: SessionBackend['listInputPanes'] = (...args) => active.listInputPanes(...args)
export const listLiveSessions: SessionBackend['listLiveSessions'] = (...args) => active.listLiveSessions(...args)

/** SessionManager's default backend follows the active selection. */
export const sessionBackend: SessionBackend = {
  SUBMIT_DELAY_MS,
  tmuxSocket,
  setTmuxSocket,
  hasTmux,
  configureServer,
  newDetachedSession,
  releaseStartupOutput,
  paneIdentity,
  paneStartCommand,
  respawnPane,
  hasSession,
  killSession,
  pasteText,
  sendKeys,
  isPaneLive,
  sendKeysNoEnter,
  sendKey,
  capturePane,
  cancelCopyMode,
  listSessions,
  listInputPanes,
  listLiveSessions
}
