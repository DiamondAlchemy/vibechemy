import { afterEach, describe, expect, it, vi } from 'vitest'
import { win32 } from 'node:path'
import { agentCatalogFor } from '@shared/agents/catalog'
import { probeWindowsFamilies } from './windowsAgentProbe'

// A home folder that cannot be read (os.homedir throws, as it does when
// USERPROFILE is gone) must only leave the ~/ sign-in files unknown. It must never turn an
// installed program into "not installed", nor touch the families without a ~/ sign-in file.
const homedir = vi.hoisted(() => vi.fn((): string => 'C:\\Profiles\\Test'))
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()), homedir }))

const BIN = 'C:\\Tools\\bin'

afterEach(() => vi.restoreAllMocks())

describe('the Windows probe when the home folder cannot be read', () => {
  it('asks for it only for ~/ sign-in files, and a failure there leaves only those sign-ins unknown', async () => {
    homedir.mockImplementation(() => {
      throw new Error('A system error occurred: uv_os_homedir returned ENOENT')
    })
    homedir.mockClear() // pathRepair's import-time FALLBACK_DIRS already called it; count the probe only
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const installed = ['claude', 'cursor-agent', 'agy', 'grok'].map((bin) =>
      win32.join(BIN, bin + '.exe').toLowerCase()
    )
    const rows = await probeWindowsFamilies(agentCatalogFor([]), {
      env: { Path: BIN },
      refreshPath: () => {},
      cwd: 'C:\\Tools',
      probes: { directory: () => true, executable: (p) => installed.includes(p.toLowerCase()) },
      run: async (_file, args) => ({ ok: true, stdout: args[0] === 'status' ? 'Logged in' : 'v1' }),
      exists: () => true
      // no `home`: the real, failing homedir() is the only source
    })
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]))
    // Installed stays installed whatever the home folder does.
    for (const id of ['claude', 'cursor', 'antigravity', 'grok']) expect(byId[id].installed, id).toBe(true)
    expect(byId.claude).toMatchObject({ version: 'v1', authed: null })
    // Families without a ~/ sign-in file never ask for the home folder and keep their own answers.
    expect(byId.cursor.authed).toBe(true)
    expect(byId.antigravity.authed).toBeNull()
    expect(byId.grok.authed).toBeNull()
    // One log line per family that has a ~/ sign-in file, naming it and the error's message.
    expect(warn.mock.calls.map((c) => c[0]).sort()).toEqual(
      ['claude', 'codex', 'kimi', 'opencode'].map(
        (id) => `[agents] sign-in file of ${id}: A system error occurred: uv_os_homedir returned ENOENT`
      )
    )
    expect(homedir).toHaveBeenCalledTimes(4)
  })
})
