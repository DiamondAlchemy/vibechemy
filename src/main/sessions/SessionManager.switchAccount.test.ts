import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { tmpdir } from 'node:os'
import { renderPosixProgram } from '@shared/launch/posix'
import { FileEnvError } from '@shared/sessionhost/protocol'
import { join } from 'node:path'
import { openDatabase } from '../db/database'
import { recoverClaudeLaunchArgs } from '@shared/sessions/claudeSwitch'
import { PresetRegistry, shellQuote } from '../presets/PresetRegistry'
import { profileLaunchEnv } from '../presets/claudeProfileConfig'
import { SessionManager, type TmuxApi } from './SessionManager'
import type { ContextProvider } from '../context/ContextProvider'
import type { ClaudeSessionEvidence } from './claudeSession'
import { parsePaneLaunch } from './parsePaneLaunch'

const sid = 'ab222222-2222-4222-8222-222222222222'
const databases: ReturnType<typeof openDatabase>[] = []
afterEach(() => databases.splice(0).forEach((db) => db.close()))
type TestTmux = {
  [K in
    | 'sendKey'
    | 'newDetachedSession'
    | 'paneIdentity'
    | 'paneStartCommand'
    | 'respawnPane'
    | 'isPaneLive'
    | 'capturePane'
    | 'releaseStartupOutput'
    | 'killSession'
    | 'hasSession'
    | 'listLiveSessions']: Mock<TmuxApi[K]>
}
function fixture(): {
  db: ReturnType<typeof openDatabase>
  manager: SessionManager
  tmux: TestTmux
  presets: PresetRegistry
} {
  const db = openDatabase(':memory:')
  databases.push(db)
  const worker = { id: 'claude-opus', name: 'Worker', command: 'claude', args: ['--model', 'opus'], env: {} }
  const lead = {
    ...worker,
    id: 'orchestrator',
    isOrchestrator: true,
    args: ['--model', 'fable', '--mcp-config', '/fixture/mcp', '--append-system-prompt', 'Lead briefing']
  }
  const presets = PresetRegistry.from([
    worker,
    lead,
    { ...lead, id: 'profile-p2-orch', claudeProfileId: 'p2' },
    { ...worker, id: 'profile-p1', claudeProfileId: 'p1' },
    { ...lead, id: 'profile-p1-orch', claudeProfileId: 'p1' }
  ])
  const tmux = {
    sendKey: vi.fn<TmuxApi['sendKey']>(async () => {}),
    newDetachedSession: vi.fn<TmuxApi['newDetachedSession']>(async () => {}),
    paneIdentity: vi.fn<TmuxApi['paneIdentity']>(async () => ({ paneId: '%1', pid: 100 })),
    paneStartCommand: vi.fn<TmuxApi['paneStartCommand']>(async () =>
      JSON.stringify(
        "claude --model sonnet --mcp-config '/original/mcp config' --append-system-prompt 'Original briefing'"
      )
    ),
    respawnPane: vi.fn<TmuxApi['respawnPane']>(async () => {}),
    isPaneLive: vi.fn<TmuxApi['isPaneLive']>(async () => true),
    capturePane: vi.fn<TmuxApi['capturePane']>(async () => ''),
    releaseStartupOutput: vi.fn<TmuxApi['releaseStartupOutput']>(async () => {}),
    killSession: vi.fn<TmuxApi['killSession']>(async () => {}),
    hasSession: vi.fn<TmuxApi['hasSession']>(async () => true),
    listLiveSessions: vi.fn<TmuxApi['listLiveSessions']>(async () => ({ ok: true, live: [] }))
  }
  const manager = new SessionManager(
    db,
    presets,
    tmux as unknown as TmuxApi,
    { prepare: async () => {} } as unknown as ContextProvider
  )
  manager.startupOverrides = { durationMs: 0 }
  manager.prepareClaudeProfile = vi.fn(async (id) => {
    if (!['p1', 'p2'].includes(id)) throw new Error('Unknown Claude profile')
    return { CLAUDE_CONFIG_DIR: `/fixture/${id}/config`, CLAUDE_SECURESTORAGE_CONFIG_DIR: `/fixture/${id}` }
  })
  manager.hasClaudeTranscript = async () => true
  manager.accountIdentity = () => 'default@example.com'
  manager.discoverClaudeConversation = vi.fn(
    async (): Promise<ClaudeSessionEvidence> => ({ sessionId: sid, state: 'idle', pid: 100 })
  )
  return { db, manager, tmux, presets }
}

describe('switch one Claude pane in place', () => {
  it('keeps the original role files on switch, failed switch rollback, and reopen', async () => {
    const { manager, presets, tmux } = fixture()
    const files = { MC_TEST_ROLE: join(tmpdir(), 'role-token') }
    presets.get('profile-p1-orch')!.envFromFile = files
    const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
    expect(tmux.respawnPane.mock.calls[0][3]).toEqual(files)
    expect(manager.rowById(row.id)?.presetId).toBe('orchestrator')
    vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: null, state: 'unknown' })
    tmux.respawnPane.mockImplementationOnce(async () => { tmux.isPaneLive.mockResolvedValue(false) })
    tmux.respawnPane.mockImplementationOnce(async () => { tmux.isPaneLive.mockResolvedValue(true) })
    expect(await manager.switchAccount(row.id, 'p1', true)).toMatchObject({ ok: false, rolledBack: true })
    const [, target, rollback] = tmux.respawnPane.mock.calls
    expect(target[2]).toContain('printf')
    expect(rollback[2]).not.toContain('printf')
    expect([target[3], rollback[3]]).toEqual([files, files])
    await manager.kill(row.id)
    expect(await manager.reopen(row.id)).toMatchObject({ ok: true })
    expect(tmux.newDetachedSession.mock.calls.at(-1)![4]).toEqual(files)
  })

  it('keeps the running account when the host refuses its replacement before spawn', async () => {
    const { manager, tmux, presets } = fixture()
    presets.get('profile-p1-orch')!.envFromFile = { MC_ROLE: join(tmpdir(), 'missing-role-file') }
    const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
    tmux.respawnPane.mockRejectedValueOnce(new FileEnvError('Cannot read the role file'))
    expect(await manager.switchAccount(row.id, 'p2')).toEqual({ ok: false, message: 'Cannot read the role file' })
    expect(tmux.respawnPane).toHaveBeenCalledTimes(1)
    expect(manager.rowById(row.id)).toMatchObject({ status: 'running', accountProfileId: 'p1' })
  })

  it('keeps the running account when its replacement fails POSIX file validation', async () => {
    const { manager, tmux, presets } = fixture()
    const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
    presets.get('profile-p1-orch')!.envFromFile = { MC_ROLE: 'relative' }
    tmux.respawnPane.mockImplementation(async (_pane, cwd, command, files) => {
      renderPosixProgram(parsePaneLaunch(cwd, command, files))
    })
    expect(await manager.switchAccount(row.id, 'p2')).toEqual({
      ok: false, message: 'Provide an absolute file path for MC_ROLE.'
    })
    expect(tmux.respawnPane).toHaveBeenCalledTimes(1)
    expect(manager.rowById(row.id)).toMatchObject({ status: 'running', accountProfileId: 'p1' })
  })

  it('keeps reopen slots stable across switch and an app restart', async () => {
    const { manager, db, presets, tmux } = fixture()
    const a = await manager.spawn('profile-p1-orch', tmpdir(), null)
    await manager.kill(a.id)
    const b = await manager.reopen(a.id)
    await manager.switchAccount(b.newId!, 'p2')
    const restarted = new SessionManager(db, presets, tmux as unknown as TmuxApi)
    expect(restarted.listClosedOrchestrators()).toEqual([])
    expect(await restarted.reopen(a.id)).toMatchObject({
      ok: false,
      message: expect.stringContaining('already running')
    })
  })
  it('does not merge two lead slots when one switches into the other login', async () => {
    const { manager, presets } = fixture()
    presets.replaceFamily('profile-p2', [
      { ...presets.get('profile-p1-orch')!, id: 'profile-p2-orch', claudeProfileId: 'p2' }
    ])
    const a = await manager.spawn('profile-p1-orch', tmpdir(), null)
    const b = await manager.spawn('profile-p2-orch', tmpdir(), null)
    await manager.switchAccount(a.id, 'p2')
    await manager.kill(b.id)
    expect(manager.listClosedOrchestrators().map((r) => r.id)).toContain(b.id)
    expect(await manager.reopen(b.id)).toMatchObject({ ok: true })
  })
  it('validates the target and rejects same-login requests before busy confirmation', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: sid, state: 'working' })
    expect(await manager.switchAccount(a.id, 'p1')).toMatchObject({
      ok: false,
      message: expect.stringContaining('already uses')
    })
    expect(await manager.switchAccount(a.id, 'absent')).toMatchObject({
      ok: false,
      message: expect.stringContaining('Unknown Claude profile')
    })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
  })
  it('refuses a switch on a retained pane with no PID', async () => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    tmux.paneIdentity.mockResolvedValue({ paneId: '%1', pid: null })
    expect(await manager.switchAccount(row.id, 'p2')).toEqual({ ok: false, message: 'This pane is no longer running' })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
  })
  it('records one successful account transition in the activity ledger', async () => {
    const { manager, db } = fixture()
    manager.claudeLoginLabel = (id) => (id === 'p1' ? 'Personal' : 'Work')
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    await manager.switchAccount(a.id, 'p2')
    expect(db.prepare("SELECT summary FROM activity WHERE kind='login'").all()).toEqual([
      { summary: expect.stringContaining('Personal -> Work') }
    ])
  })
  it.each([false, true])(
    'rebuilds current role args at switch and reopen while keeping explicit overrides: %s',
    async (override) => {
      const { manager, tmux, presets, db } = fixture()
      const lead = presets.get('profile-p1-orch')!
      const a = await manager.spawn(
        lead.id,
        tmpdir(),
        null,
        override
          ? {
              argsOverride: ['--model', 'haiku', ...lead.args.slice(2)],
              sandbox: 'read-only'
            }
          : {}
      )
      const stored = JSON.parse(
        (db.prepare('SELECT claude_launch_args AS args FROM sessions WHERE id=?').get(a.id) as { args: string }).args
      )
      expect(JSON.stringify(stored)).not.toContain('Lead briefing')
      lead.args = ['--model', 'sonnet', '--mcp-config', '/new/mcp', '--append-system-prompt', 'New briefing']
      expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({ ok: true })
      const check = (command: string): void => {
        expect(command).toContain('--model ' + (override ? 'haiku' : 'sonnet'))
        expect(command).toContain('--mcp-config /new/mcp')
        expect(command).toContain("--append-system-prompt 'New briefing'")
        expect(command).not.toContain('Lead briefing')
        if (override) expect(command).toContain('--disallowedTools Write,Edit')
      }
      check(tmux.respawnPane.mock.calls[0][2])
      await manager.kill(a.id)
      expect(await manager.reopen(a.id)).toMatchObject({ ok: true })
      check(tmux.newDetachedSession.mock.calls.at(-1)![2])
    }
  )
  it('updates automatic lead titles and display labels but preserves a named title', async () => {
    const { manager, db } = fixture()
    manager.claudeLoginLabel = (id) => (id === 'p2' ? 'Work' : 'Personal')
    const a = await manager.spawn('profile-p1-orch', tmpdir(), null)
    await manager.switchAccount(a.id, 'p2')
    expect(manager.rowById(a.id)).toMatchObject({
      title: 'Work · Fable',
      paneLabel: 'Work · Fable',
      launchPresetId: 'profile-p1-orch'
    })
    db.prepare('UPDATE sessions SET title=? WHERE id=?').run('My named lead', a.id)
    await manager.switchAccount(a.id, null)
    expect(manager.rowById(a.id)).toMatchObject({ title: 'My named lead', paneLabel: 'Claude · Fable' })
  })
  it('refuses a signed-out target before interrupting any pane', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    manager.claudeLoginStatus = async () => 'signed-out'
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({
      ok: false,
      message: expect.stringContaining('signed out')
    })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
  })
  it('rolls back a live CLI that reports Not logged in', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    tmux.respawnPane.mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue('Not logged in · Run /login')
    })
    tmux.respawnPane.mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue('Ready')
    })
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({
      ok: false,
      rolledBack: true,
      message: expect.stringContaining('Not logged in')
    })
    expect(manager.rowById(a.id)?.accountProfileId).toBe('p1')
  })
  it('requires confirmation for waiting permission prompts and includes the reason', async () => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({
      sessionId: sid,
      state: 'waiting',
      waitingFor: 'permission prompt'
    })
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      message: expect.stringContaining('waiting for your answer: permission prompt')
    })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
  })
  it.each(['profile-p1', 'profile-p1-orch'])(
    'switches a fresh no-turn %s using its UUID without resume',
    async (preset) => {
      const { manager, tmux } = fixture()
      manager.hasClaudeTranscript = async () => false
      const row = await manager.spawn(preset, tmpdir(), null, { openingPrompt: '' })
      expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
      expect(tmux.respawnPane.mock.calls[0][2]).toContain('--session-id ' + sid)
      expect(tmux.respawnPane.mock.calls[0][2]).not.toContain('--resume')
    }
  )
  it('rolls back a failed replacement into the original pane and login', async () => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    const original = manager.rowById(row.id)
    tmux.respawnPane.mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
      tmux.capturePane.mockResolvedValue('replacement failed')
    })
    tmux.respawnPane.mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(true)
    })
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
    expect(tmux.respawnPane).toHaveBeenCalledTimes(2)
    expect(manager.rowById(row.id)).toMatchObject({ ...original, lastSeenAt: expect.any(Number) })
  })
  it('kills a double-failed replacement and emits a revivable unexpected exit with output', async () => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    const exited = vi.fn()
    manager.onUnexpectedExit = exited
    tmux.respawnPane.mockImplementation(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
      tmux.capturePane.mockResolvedValue('CLI failed')
    })
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false })
    expect(tmux.killSession).toHaveBeenCalledWith(row.tmuxName)
    expect(exited).toHaveBeenCalledWith(row.id)
    expect(manager.rowById(row.id)).toMatchObject({
      accountProfileId: 'p1',
      status: 'exited',
      lastOutput: expect.stringContaining('CLI failed')
    })
  })
  it('requests fresh identity on ordinary launch, switch and revive', async () => {
    const { manager } = fixture()
    manager.refreshClaudeIdentity = vi.fn(async () => 123)
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    expect(a.accountVerifiedAfter).toBe(123)
    await manager.switchAccount(a.id, 'p2')
    await manager.kill(a.id)
    await manager.revive(a.id)
    expect(vi.mocked(manager.refreshClaudeIdentity).mock.calls.map((c) => c[0])).toEqual(['p1', 'p2', 'p2'])
  })
  it.each(['exit', 'census'])('rejects stale %s observations from before a successful relaunch', async (probe) => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    let release!: () => void
    if (probe === 'exit')
      tmux.isPaneLive.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            release = () => resolve(false)
          })
      )
    else
      tmux.listLiveSessions.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve({ ok: true, live: [] })
          })
      )
    const pending = probe === 'exit' ? manager.markExitedIfGone(a.id) : manager.reconcile()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({ ok: true })
    release()
    await pending
    expect(manager.rowById(a.id)).toMatchObject({ status: 'running', accountProfileId: 'p2' })
  })
  it.each(['recovered command', 'v1 record'])(
    'preserves the running legacy model and permission flags from a %s',
    async (source) => {
      for (const permissions of [
        ['--permission-mode=plan', '--allowedTools', 'Read,Grep', '--disallowed-tools=Write,Edit'],
        ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions'],
        []
      ]) {
        const { manager, tmux, db, presets } = fixture()
        const a = await manager.spawn('profile-p1-orch', tmpdir(), null)
        const model = 'custom-model14'
        expect(model).toHaveLength(14)
        const modelArgs = source === 'v1 record' ? [`--model=${model}`] : ['--model', model]
        const original = [
          ...modelArgs,
          ...permissions,
          '--mcp-config',
          '/old/mcp',
          '--append-system-prompt',
          'Old briefing'
        ]
        tmux.paneStartCommand.mockResolvedValue(JSON.stringify(['claude', ...original].map(shellQuote).join(' ')))
        db.prepare('UPDATE sessions SET claude_launch_args=? WHERE id=?').run(
          source === 'v1 record' ? JSON.stringify({ version: 1, args: original, sandbox: 'full' }) : null,
          a.id
        )
        for (const target of ['p2', 'p1']) {
          expect(await manager.switchAccount(a.id, target)).toMatchObject({ ok: true })
          const command = tmux.respawnPane.mock.calls.at(-1)![2]
          const args = recoverClaudeLaunchArgs(command)!
          expect(args).toEqual(expect.arrayContaining([...modelArgs, ...permissions]))
          expect(args).toEqual(
            expect.arrayContaining(['--mcp-config', '/fixture/mcp', '--append-system-prompt', 'Lead briefing'])
          )
          expect(args).not.toContain('Old briefing')
          expect(args).not.toContain('/old/mcp')
          expect(args).not.toContain('fable')
          expect(args).not.toContain('changed-role-model')
          if (!permissions.includes('--dangerously-skip-permissions'))
            expect(args).not.toContain('--dangerously-skip-permissions')
          if (!permissions.length) expect(command).not.toMatch(/--(?:permission|allowed|disallowed)/)
          // Metadata saved by the first switch must survive another switch and changed role defaults.
          presets.replaceFamily('profile-p1', [
            {
              ...presets.get('profile-p1-orch')!,
              args: [
                '--model',
                'changed-role-model',
                '--dangerously-skip-permissions',
                '--mcp-config',
                '/fixture/mcp',
                '--append-system-prompt',
                'Lead briefing'
              ]
            }
          ])
        }
        await manager.kill(a.id)
        expect(await manager.reopen(a.id)).toMatchObject({ ok: true })
        const reopenedArgs = recoverClaudeLaunchArgs(tmux.newDetachedSession.mock.calls.at(-1)![2])!
        expect(reopenedArgs).toEqual(expect.arrayContaining([...modelArgs, ...permissions]))
        if (!permissions.includes('--dangerously-skip-permissions'))
          expect(reopenedArgs).not.toContain('--dangerously-skip-permissions')
      }
    }
  )
  it('refuses ambiguous legacy launch commands without interrupting the pane', async () => {
    const { manager, tmux, db } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null)
    db.prepare('UPDATE sessions SET claude_launch_args=NULL WHERE id=?').run(a.id)
    tmux.paneStartCommand.mockResolvedValue('custom-wrapper claude')
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({
      ok: false,
      message: expect.stringContaining('Cannot safely recover')
    })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
    expect(manager.rowById(a.id)?.accountProfileId).toBe('p1')
  })
  it('records a fresh UUID and preserves a worker override, exact row and all siblings', async () => {
    const { manager, tmux, db } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null, {
      argsOverride: ['--model', 'sonnet', '--permission-mode', 'plan'],
      sandbox: 'read-only',
      owner: 'lead',
      task: 'build',
      callsign: 'Chase',
      inheritIsolation: { branch: 'vc/work', originRoot: '/root' }
    })
    const b = await manager.spawn('profile-p1', tmpdir(), null)
    const before = manager.rowById(a.id)!
    const sibling = manager.rowById(b.id)
    expect(a.claudeSessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(tmux.newDetachedSession.mock.calls[0][2]).toContain(`--session-id ${a.claudeSessionId}`)
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({
      ok: true,
      sessionId: a.id,
      conversationId: sid,
      picker: false
    })
    expect(tmux.newDetachedSession).toHaveBeenCalledTimes(2)
    expect(tmux.respawnPane).toHaveBeenCalledWith(
      '%1', before.cwd, expect.stringContaining(`--resume ${sid}`), undefined
    )
    const command = tmux.respawnPane.mock.calls[0][2]
    expect(command).toContain('CLAUDE_CONFIG_DIR=/fixture/p2/config')
    expect(command).toContain('--model sonnet --permission-mode manual --disallowedTools Write,Edit')
    expect(command).not.toContain('--mcp-config')
    expect(manager.rowById(a.id)).toMatchObject({
      ...before,
      presetId: 'claude-opus',
      paneLabel: 'p2 · Sonnet',
      title: 'p2 · Sonnet · vc/work',
      accountProfileId: 'p2',
      claudeSessionId: sid,
      lastSeenAt: expect.any(Number)
    })
    expect(manager.rowById(b.id)).toEqual(sibling)
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 2 })
  })
  it('keeps lead tools/briefing/model and can return to Default login', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('profile-p1-orch', tmpdir(), null)
    await manager.switchAccount(a.id, null)
    expect(manager.rowById(a.id)).toMatchObject({
      presetId: 'orchestrator',
      accountProfileId: null,
      accountEmail: 'default@example.com'
    })
    const command = tmux.respawnPane.mock.calls[0][2]
    expect(command).toContain('--model fable --mcp-config /fixture/mcp --append-system-prompt')
    expect(command).toContain('Lead briefing')
    expect(command).toContain('env -u CLAUDE_CONFIG_DIR -u CLAUDE_SECURESTORAGE_CONFIG_DIR')
    expect(command).not.toContain('CLAUDE_CONFIG_DIR=')
  })
  it('requires confirmation for a working or unknown turn before interrupting anything', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: sid, state: 'working' })
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({ ok: false, requiresConfirmation: true })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
    expect(await manager.switchAccount(a.id, 'p2', true)).toMatchObject({ ok: true })
  })
  it('warns in the pane and opens a picker when current ID cannot be proved', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: null, state: 'unknown' })
    expect(await manager.switchAccount(a.id, 'p2', true)).toMatchObject({
      ok: true,
      picker: true,
      conversationId: null
    })
    const command = tmux.respawnPane.mock.calls[0][2]
    expect(command).toContain('current conversation could not be verified')
    expect(command).toMatch(/--resume$/)
    expect(command).not.toContain('--continue')
    expect(command).not.toContain(a.claudeSessionId)
    expect(manager.rowById(a.id)?.claudeSessionId).toBeNull()
  })
  it('leaves the running pane unchanged when target preparation fails', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    const before = manager.rowById(a.id)
    expect(await manager.switchAccount(a.id, 'absent')).toMatchObject({
      ok: false,
      message: expect.stringContaining('Unknown Claude profile')
    })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
    expect(manager.rowById(a.id)).toEqual(before)
  })
  it('serializes per pane, keeps it listed and rejects a close that won preparation', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    let release!: () => void
    manager.prepareClaudeProfile = async () => {
      await new Promise<void>((r) => {
        release = r
      })
      return {}
    }
    const pending = manager.switchAccount(a.id, 'p2')
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(manager.list().map((r) => r.id)).toContain(a.id)
    expect(await manager.switchAccount(a.id, 'p1')).toMatchObject({ ok: false })
    await manager.kill(a.id)
    release()
    expect(await pending).toMatchObject({ ok: false })
    expect(tmux.respawnPane).not.toHaveBeenCalled()
  })
  it('retains the original account and failure evidence when replacement and rollback exit', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('claude-opus', tmpdir(), null)
    tmux.respawnPane.mockImplementation(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
      tmux.capturePane.mockResolvedValue('CLI failed')
    })
    expect(await manager.switchAccount(a.id, 'p2')).toMatchObject({ ok: false })
    expect(manager.rowById(a.id)).toMatchObject({
      accountProfileId: null,
      status: 'exited',
      lastOutput: expect.stringContaining('CLI failed')
    })
  })
  it('revives a switched pane with its new account and saved worker arguments', async () => {
    const { manager, tmux } = fixture()
    const a = await manager.spawn('profile-p1', tmpdir(), null, { argsOverride: ['--model', 'sonnet'] })
    await manager.switchAccount(a.id, 'p2')
    await manager.kill(a.id)
    const r = await manager.revive(a.id)
    expect(r.ok).toBe(true)
    expect(manager.rowById(r.newId!)?.accountProfileId).toBe('p2')
    expect(tmux.newDetachedSession.mock.calls.at(-1)?.[2]).toContain('--model sonnet')
  })
})

it('carries trust to the target before relaunch and accepts a remaining dialog before reporting success', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  const trust = vi.fn(async () => true)
  manager.trustClaudeFolder = trust
  manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 5 }
  tmux.respawnPane.mockImplementationOnce(async () => {
    expect(trust).toHaveBeenCalledWith('p2', row.cwd)
    tmux.capturePane.mockResolvedValue(
      'Quick safety check\n❯ No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel'
    )
  })
  tmux.sendKey.mockImplementation(async (_pane, key) => {
    if (key === 'Enter') tmux.capturePane.mockResolvedValue('Ready')
  })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
  expect(tmux.sendKey.mock.calls.map((c) => c[1])).toEqual(['Down', 'Enter'])
})
it('never reports a resumed switch while a folder trust dialog remains', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 5 }
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue(
        'Quick safety check\n❯ No, exit\nYes, I trust this folder\nEnter to confirm · Esc to cancel'
      )
    })
    .mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue('Ready')
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({
    ok: false,
    rolledBack: true,
    message: expect.stringContaining('trust')
  })
})

it('rolls back a switch whose short pane sits on a trust question it cannot answer', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 5 }
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue('Quick safety check\n❯ No, exit\nEnter to confirm · Esc to cancel')
    })
    .mockImplementationOnce(async () => {
      tmux.capturePane.mockResolvedValue('Ready')
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({
    ok: false,
    rolledBack: true,
    message: expect.stringContaining('trust')
  })
  expect(tmux.sendKey).not.toHaveBeenCalled()
  expect(tmux.respawnPane).toHaveBeenCalledTimes(2)
  expect(manager.rowById(row.id)?.accountProfileId).toBe('p1')
})

it.each(['Five', 'Six'])(
  'does not reject or kill %s because the conversation/picker contains login words',
  async (name) => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    if (name === 'Six')
      vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: null, state: 'idle' })
    tmux.capturePane.mockResolvedValue(
      name === 'Five'
        ? '❯ Not logged in\nA prior user message\nReady'
        : 'Resume Session\n❯ Not logged in\nEnter to resume'
    )
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
    expect(tmux.killSession).not.toHaveBeenCalled()
    expect(manager.rowById(row.id)?.status).toBe('running')
  }
)
it('checks only an unknown preflight and only the exact footer in the bottom status region', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  tmux.capturePane.mockResolvedValue('Not logged in · Run /login')
  manager.claudeLoginStatus = async () => 'signed-in'
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
  manager.claudeLoginStatus = async () => 'unknown'
  tmux.capturePane.mockResolvedValue('Not logged in · Run /login\nconversation\nmore history\n❯ ready\nstatus')
  expect(await manager.switchAccount(row.id, 'p1')).toMatchObject({ ok: true })
})
it('never rejects rollback text or kills a live rollback after a probe failure', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
    })
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(true)
      tmux.capturePane.mockResolvedValue('Not logged in · Run /login')
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
  expect(tmux.killSession).not.toHaveBeenCalled()
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
    })
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockRejectedValueOnce(new Error('transient census failure')).mockResolvedValue(true)
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({
    ok: false,
    message: expect.stringContaining('live pane')
  })
  expect(tmux.killSession).not.toHaveBeenCalled()
  expect(manager.rowById(row.id)?.status).toBe('running')
})

it('switches a fleet-shaped private profile row with NULL saved args without losing opus or full permissions', async () => {
  const { manager, tmux, db } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  db.prepare('UPDATE sessions SET claude_launch_args=NULL WHERE id=?').run(row.id)
  tmux.paneStartCommand.mockResolvedValue(
    JSON.stringify(`claude --model opus --dangerously-skip-permissions --session-id ${sid}`)
  )
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
  expect(tmux.respawnPane.mock.calls[0][2]).toContain(`--model opus --dangerously-skip-permissions --resume ${sid}`)
})
it.each(['dollar briefing', 'picker notice', 'non-ASCII corruption'])(
  'builds modern rollback from Vibechemy data, ignoring %s in tmux start command',
  async (variant) => {
    const { manager, tmux, presets } = fixture()
    const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
    const role = presets.get('profile-p1-orch')!
    role.args = [
      '--model',
      'haiku',
      '--append-system-prompt',
      'Current — $HOME briefing',
      '--mcp-config',
      '/current/mcp'
    ]
    tmux.paneStartCommand.mockResolvedValue(
      variant === 'picker notice'
        ? 'printf notice; env claude --resume'
        : variant === 'dollar briefing'
          ? '"claude --append-system-prompt \'use \\$HOME\'"'
          : 'claude --append-system-prompt "Corrupted _ briefing"'
    )
    tmux.respawnPane
      .mockImplementationOnce(async () => {
        tmux.isPaneLive.mockResolvedValue(false)
      })
      .mockImplementationOnce(async () => {
        tmux.isPaneLive.mockResolvedValue(true)
      })
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
    expect(tmux.paneStartCommand).not.toHaveBeenCalled()
    const args = recoverClaudeLaunchArgs(tmux.respawnPane.mock.calls[1][2])!
    expect(args).toEqual(
      expect.arrayContaining([
        '--model',
        'haiku',
        '--append-system-prompt',
        'Current — $HOME briefing',
        '--mcp-config',
        '/current/mcp'
      ])
    )
    expect(tmux.respawnPane.mock.calls[1][2]).toContain('CLAUDE_CONFIG_DIR=/fixture/p1/config')
    expect(tmux.respawnPane.mock.calls[1][2]).toContain('--resume ' + sid)
  }
)
it('a pane launched into the picker remains switchable with its saved v2 overrides', async () => {
  const { manager, tmux } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  vi.mocked(manager.discoverClaudeConversation).mockResolvedValue({ sessionId: null, state: 'idle' })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true, picker: true })
  tmux.paneStartCommand.mockResolvedValue(tmux.respawnPane.mock.calls[0][2])
  expect(await manager.switchAccount(row.id, 'p1')).toMatchObject({ ok: true, picker: true })
})

it('isolates a legacy same-login pane in place and then refuses the same login for its normal private row', async () => {
  const { manager, tmux, db } = fixture()
  manager.claudeLoginLabel = () => 'Personal'
  const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
  manager.rename(row.id, { title: 'Personal lead' })
  db.prepare('UPDATE sessions SET account_profile_id=NULL,claude_launch_args=NULL WHERE id=?').run(row.id)
  tmux.paneStartCommand.mockResolvedValue(
    JSON.stringify(
      `env CLAUDE_SECURESTORAGE_CONFIG_DIR=/legacy/p1 claude --model opus --dangerously-skip-permissions --session-id ${sid}`
    )
  )
  expect(await manager.switchAccount(row.id, 'p1')).toMatchObject({ ok: true, conversationId: sid })
  expect(db.prepare("SELECT summary FROM activity WHERE kind='login'").all()).toEqual([
    { summary: 'Personal lead: isolated onto its private Personal config' }
  ])
  expect(manager.rowById(row.id)).toMatchObject({
    accountProfileId: 'p1',
    presetId: 'orchestrator',
    launchPresetId: 'profile-p1-orch'
  })
  expect(tmux.respawnPane.mock.calls[0][2]).toContain('CLAUDE_CONFIG_DIR=/fixture/p1/config')
  expect(tmux.respawnPane.mock.calls[0][2]).toContain('--resume ' + sid)
  expect(await manager.switchAccount(row.id, 'p1')).toMatchObject({
    ok: false,
    message: expect.stringContaining('already uses')
  })
  expect(tmux.respawnPane).toHaveBeenCalledTimes(1)
})
// Recovers a POSIX cwd guard from a legacy tmux start command.
it.skipIf(process.platform === 'win32')('a legacy pane remains switchable after a cwd-guarded rollback with no saved arguments', async () => {
  const { manager, tmux, db } = fixture()
  const row = await manager.spawn('profile-p1', tmpdir(), null)
  db.prepare('UPDATE sessions SET account_profile_id=NULL,claude_launch_args=NULL WHERE id=?').run(row.id)
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
    })
    .mockImplementationOnce(async (_paneId, cwd, command) => {
      tmux.isPaneLive.mockResolvedValue(true)
      // Model the command retained by tmux after its launch seam adds the cwd guard.
      tmux.paneStartCommand.mockResolvedValue(JSON.stringify(`cd -- ${shellQuote(cwd)} && ${command}`))
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
  expect(db.prepare('SELECT claude_launch_args FROM sessions WHERE id=?').get(row.id)).toEqual({
    claude_launch_args: null
  })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
  expect(tmux.respawnPane).toHaveBeenCalledTimes(3)
  expect(tmux.respawnPane.mock.calls[2][2]).toContain('--model sonnet')
})

it('legacy rollback restores only the profile store and never invalidates the Default stamp', async () => {
  const { manager, tmux, db } = fixture()
  const row = await manager.spawn('profile-p1-orch', tmpdir(), null)
  db.prepare('UPDATE sessions SET account_profile_id=NULL,claude_launch_args=NULL WHERE id=?').run(row.id)
  manager.refreshClaudeIdentity = vi.fn(async () => 42)
  tmux.respawnPane
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(false)
    })
    .mockImplementationOnce(async () => {
      tmux.isPaneLive.mockResolvedValue(true)
    })
  expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: false, rolledBack: true })
  expect(manager.refreshClaudeIdentity).toHaveBeenCalledTimes(1)
  expect(manager.refreshClaudeIdentity).toHaveBeenCalledWith('p2')
  const command = tmux.respawnPane.mock.calls[1][2]
  expect(command).toContain('CLAUDE_SECURESTORAGE_CONFIG_DIR=')
  expect(command).not.toContain('CLAUDE_CONFIG_DIR=')
  expect(manager.rowById(row.id)?.accountProfileId).toBeNull()
})

it('updates automatic branch titles across switches but preserves operator titles', async () => {
  for (const custom of [false, true]) {
    const { manager, db } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null, {
      inheritIsolation: { branch: 'vc/work', originRoot: tmpdir() }
    })
    if (custom) db.prepare('UPDATE sessions SET title=? WHERE id=?').run('My special worker', row.id)
    for (const account of ['p2', 'p1']) {
      expect(await manager.switchAccount(row.id, account)).toMatchObject({ ok: true })
      const next = manager.rowById(row.id)!
      expect(next.title).toBe(custom ? 'My special worker' : `${next.paneLabel} · vc/work`)
    }
  }
})

it.each([false, true])(
  'switches a conversation quoting trust options without injecting keys (fallback=%s)',
  async (fallback) => {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    manager.trustClaudeFolder = async () => fallback
    manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 5 }
    tmux.capturePane.mockResolvedValue('❯ We discussed Yes, I trust this folder or No, exit\nReady\n❯')
    expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
    expect(tmux.sendKey).not.toHaveBeenCalled()
    expect(tmux.respawnPane).toHaveBeenCalledOnce()
  }
)

it('only uses the trust fallback when the target lacked trust or the carry failed', async () => {
  for (const mode of ['trusted', 'untrusted', 'failed']) {
    const { manager, tmux } = fixture()
    const row = await manager.spawn('profile-p1', tmpdir(), null)
    manager.trustClaudeFolder = async () => {
      if (mode === 'failed') throw new Error('held config lock')
      return mode === 'untrusted'
    }
    manager.paneStableOverrides = { floorMs: 0, pollMs: 1, maxWaitMs: 5 }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // Already trusted needs only the final startup screen, not the fallback's extra probe.
      tmux.capturePane.mockClear()
      expect(await manager.switchAccount(row.id, 'p2')).toMatchObject({ ok: true })
      expect(tmux.capturePane).toHaveBeenCalledTimes(mode === 'trusted' ? 2 : 3)
    } finally {
      warn.mockRestore()
    }
  }
})

it.each(['canonical', 'profile-worker', 'profile-lead'])(
  'rescues a removed source profile and can roll back without preparing it: %s',
  async (kind) => {
    for (const failTarget of [false, true]) {
      const { manager, tmux, db, presets } = fixture()
      const row = await manager.spawn(kind === 'profile-lead' ? 'profile-p1-orch' : 'profile-p1', tmpdir(), null)
      if (kind === 'canonical') db.prepare('UPDATE sessions SET preset_id=? WHERE id=?').run('claude-opus', row.id)
      presets.replaceFamily('profile-p1', [])
      manager.claudeHome = '/scratch-home'
      manager.prepareClaudeProfile = vi.fn(async (id) => {
        if (id === 'p1') throw new Error('Unknown Claude profile')
        return { CLAUDE_CONFIG_DIR: '/fixture/p2/config', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/fixture/p2' }
      })
      expect(manager.rowById(row.id)?.isClaude).toBe(true)
      if (failTarget)
        tmux.respawnPane
          .mockImplementationOnce(async () => {
            tmux.isPaneLive.mockResolvedValue(false)
          })
          .mockImplementationOnce(async () => {
            tmux.isPaneLive.mockResolvedValue(true)
          })
      expect(await manager.switchAccount(row.id, 'p2')).toMatchObject(
        failTarget ? { ok: false, rolledBack: true } : { ok: true, conversationId: sid }
      )
      expect(manager.prepareClaudeProfile).toHaveBeenCalledExactlyOnceWith('p2')
      if (failTarget) {
        const rollback = tmux.respawnPane.mock.calls[1][2]
        // Built and quoted as the product builds them: on Windows the path holds backslashes and is quoted.
        const rescued = profileLaunchEnv(join('/scratch-home', '.vibechemy'), 'p1')
        expect(rollback).toContain(`CLAUDE_CONFIG_DIR=${shellQuote(rescued.CLAUDE_CONFIG_DIR)}`)
        expect(rollback).toContain(
          `CLAUDE_SECURESTORAGE_CONFIG_DIR=${shellQuote(rescued.CLAUDE_SECURESTORAGE_CONFIG_DIR)}`
        )
        expect(rollback).toContain('--resume ' + sid)
      }
      expect(await manager.switchAccount(row.id, 'p1')).toMatchObject({ ok: false, message: 'Unknown Claude profile' })
    }
  }
)
