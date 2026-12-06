import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSetupService } from './AgentSetupService'
import { presetsFromModels } from '@shared/agents/opencode'

// The macOS/Linux probe: every call is recorded, and `answer` decides what the login shell prints.
const shell = vi.hoisted(() => ({
  calls: [] as { bin: string; args: string[]; timeout: unknown }[],
  answer: ((): string | null => null) as (cmd: string) => string | null
}))
type Callback = (error: Error | null, out?: string) => void
vi.mock('node:child_process', () => ({
  execFile: (bin: string, args: string[], opts: { timeout?: number }, cb: Callback) => {
    shell.calls.push({ bin, args, timeout: opts.timeout })
    const out = shell.answer(args[1])
    if (out === null) cb(new Error('fixture missing CLI'))
    else cb(null, out)
  }
}))
vi.mock('node:fs', () => ({ existsSync: () => false }))

beforeEach(() => {
  shell.calls.length = 0
  shell.answer = () => null
})

describe('live agent roster status', () => {
  it('maps edited OpenCode preset IDs and rereads the current roster on every probe', async () => {
    let models = [{ id: 'opencode-glm-flash-zai-coding-pla', label: 'GLM Flash', model: 'fixture/glm' }]
    // Platform named explicitly, so this runs the login-shell probe on a Windows test host too.
    const service = new AgentSetupService(() => presetsFromModels(models), { platform: 'darwin' })
    const first = (await service.probeAll()).find((row) => row.id === 'opencode')!
    expect(first.presets).toEqual([models[0].id])
    expect(first.installed).toBe(false)
    expect(first.title).toBe('OpenCode')
    models = [{ id: 'opencode-new', label: 'New', model: 'fixture/new' }]
    expect((await service.probeAll()).find((row) => row.id === 'opencode')!.presets).toEqual(['opencode-new'])
  })

  it('keeps the macOS and Linux probe exactly: zsh -lc commands, limits and the row shape', async () => {
    shell.answer = (cmd) =>
      cmd === 'command -v cursor-agent'
        ? '/home/x/.local/bin/cursor-agent\n'
        : cmd === 'cursor-agent --version 2>/dev/null | head -1'
          ? '2026.11.01\n'
          : cmd === 'cursor-agent status'
            ? 'Logged in as x\n'
            : null
    for (const platform of ['darwin', 'linux'] as const) {
      shell.calls.length = 0
      const rows = await new AgentSetupService(() => [], { platform }).probeAll()
      expect(shell.calls.every((c) => c.bin === '/bin/zsh' && c.args[0] === '-lc')).toBe(true)
      const commands = shell.calls.map((c) => [c.args[1], c.timeout])
      for (const bin of ['claude', 'codex', 'cursor-agent', 'agy', 'grok', 'kimi', 'opencode'])
        expect(commands).toContainEqual([`command -v ${bin}`, 5_000])
      expect(commands).toContainEqual(['cursor-agent --version 2>/dev/null | head -1', 8_000])
      expect(commands).toContainEqual(['cursor-agent status', 10_000])
      expect(commands).toHaveLength(9)
      const cursor = rows.find((r) => r.id === 'cursor')!
      expect(cursor).toEqual({
        id: 'cursor',
        title: 'Cursor',
        bin: 'cursor-agent',
        presets: [],
        installed: true,
        version: '2026.11.01',
        authed: true,
        install: 'curl https://cursor.com/install -fsS | bash',
        login: 'cursor-agent login',
        note: undefined
      })
      // The Windows-only fields never appear off Windows: the Mac card renders exactly as before,
      // account profiles editor included.
      expect(rows.every((r) => !('launcher' in r) && !('accountProfilesNote' in r))).toBe(true)
      expect(Object.keys(rows.find((r) => r.id === 'claude')!).sort()).toEqual(
        ['authed', 'bin', 'id', 'install', 'installed', 'login', 'note', 'presets', 'title', 'version'].sort()
      )
    }
  })
})
