/**
 * Decides, before userData is pinned, which identity and which session backend
 * this instance runs with. The backend depends on the identity (only dev may
 * opt into the host on macOS/Linux) and the dev-host combination then needs its
 * own userData, so both are resolved here in that order.
 *
 * Dev on the host and dev on tmux must never share one roster: each one's
 * reconcile would mark the other's live panes exited. Only the userData folder
 * (database, session-host state, single-instance lock) is split; port, tmux
 * socket and orchestrator folder stay dev's. Windows has no tmux, so the host
 * is its only backend and it keeps the normal names. Pure: no Electron imports.
 */
import { resolveIdentity, type InstanceIdentity } from './identity'
import { selectBackend, type SessionBackendKind } from '../sessions/selectBackend'

export interface InstancePlan {
  identity: InstanceIdentity
  backend: SessionBackendKind
}

export function resolveInstance(platform: NodeJS.Platform, packaged: boolean, env: NodeJS.ProcessEnv): InstancePlan {
  const identity = resolveIdentity(packaged, env)
  const backend = selectBackend({ platform, identity, env })
  if (backend === 'host' && platform !== 'win32') {
    return { backend, identity: { ...identity, userDataDirName: `${identity.userDataDirName}-host` } }
  }
  return { backend, identity }
}
