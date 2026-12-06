/**
 * Pure policy choosing the session backend for this Vibechemy instance.
 *
 * - Windows (`win32`): always `'host'` (tmux is not available).
 * - macOS / Linux development identity (`identity.isDev === true`) with
 *   `MC_SESSION_BACKEND=host`: `'host'` (for trying the session host locally
 *   without ever touching the packaged production app).
 * - Everywhere else (including packaged production on macOS/Linux regardless
 *   of environment variables): `'tmux'`.
 */
import type { InstanceIdentity } from '../boot/identity'

export type SessionBackendKind = 'tmux' | 'host'

export interface SelectBackendInput {
  platform: NodeJS.Platform
  identity: Pick<InstanceIdentity, 'isDev'>
  env: NodeJS.ProcessEnv
}

export function selectBackend({ platform, identity, env }: SelectBackendInput): SessionBackendKind {
  if (platform === 'win32') return 'host'
  if (identity.isDev && env.MC_SESSION_BACKEND === 'host') return 'host'
  return 'tmux'
}
