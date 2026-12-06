import { describe, expect, it } from 'vitest'
import { resolveIdentity } from './identity'
import { resolveInstance } from './instancePlan'

const PLATFORMS = ['darwin', 'linux', 'win32'] as const
const ENVS = [{}, { MC_SESSION_BACKEND: 'host' }, { MC_SESSION_BACKEND: 'tmux' }]

describe('resolveInstance', () => {
  for (const platform of PLATFORMS) {
    for (const packaged of [true, false]) {
      for (const env of ENVS) {
        const label = `${platform}, ${packaged ? 'packaged' : 'dev'}, MC_SESSION_BACKEND=${env.MC_SESSION_BACKEND ?? '(unset)'}`
        it(label, () => {
          const base = resolveIdentity(packaged, env)
          const devHostOnPosix = platform !== 'win32' && !packaged && env.MC_SESSION_BACKEND === 'host'
          const backend = platform === 'win32' || devHostOnPosix ? 'host' : 'tmux'
          const userDataDirName = devHostOnPosix ? 'vibechemy-dev-host' : base.userDataDirName
          expect(resolveInstance(platform, packaged, env)).toEqual({
            backend,
            identity: { ...base, userDataDirName }
          })
        })
      }
    }
  }

  it('leaves the port, tmux socket and orchestrator folder of the dev-host combination as dev', () => {
    const { identity } = resolveInstance('darwin', false, { MC_SESSION_BACKEND: 'host' })
    expect(identity).toEqual({
      isDev: true,
      userDataDirName: 'vibechemy-dev-host',
      mcpPort: 4881,
      tmuxSocket: 'vibechemy-dev',
      orchestratorDirName: 'orchestrator-dev'
    })
  })

  it('keeps production on macOS byte-identical to resolveIdentity, whatever the variable says', () => {
    for (const env of ENVS) {
      expect(resolveInstance('darwin', true, env)).toEqual({ backend: 'tmux', identity: resolveIdentity(true, env) })
    }
  })

  it('keeps the normal folder names on Windows, where the host is the only backend', () => {
    expect(resolveInstance('win32', true, {}).identity.userDataDirName).toBe('vibechemy')
    expect(resolveInstance('win32', false, {}).identity.userDataDirName).toBe('vibechemy-dev')
    expect(resolveInstance('win32', false, { MC_SESSION_BACKEND: 'host' }).identity.userDataDirName).toBe(
      'vibechemy-dev'
    )
  })
})
