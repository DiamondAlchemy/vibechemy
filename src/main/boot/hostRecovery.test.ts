import { describe, expect, it, vi } from 'vitest'
import { SessionHostRefusal } from '../sessionhost/launcher'
import { committedFreshPending, committedRestorePending } from '../sessionhost/hostRefusal'
import {
  type HostRecoveryDialog,
  asHostRefusal,
  chooseHostRecovery,
  hostRecoveryChoices,
  hostRecoveryDialog,
  parseHostRecoveryEnv,
  setAsideEvents,
  setAsideSummary,
  type HostRefusalFacts
} from './hostRecovery'

const recordPath = '/data/vibechemy-dev-host/session-host.json'
const logPath = '/data/vibechemy-dev-host/session-host/host.log'
const reason = 'The recorded session host is alive but its endpoint cannot be reached.'

describe('asHostRefusal', () => {
  it("reads the launcher's typed refusal, with the pid only when the launcher verified it", () => {
    expect(asHostRefusal(new SessionHostRefusal('host-unreachable', reason, recordPath, 4242))).toEqual({
      code: 'host-unreachable',
      message: reason,
      recordPath,
      pid: 4242,
      canStartFresh: false
    })
    expect(asHostRefusal(new SessionHostRefusal('record-damaged', reason, recordPath))).toEqual({
      code: 'record-damaged',
      message: reason,
      recordPath,
      canStartFresh: false
    })
  })

  it('carries the authenticated host pids and the recovery target the launcher attached', () => {
    const ambiguous = new SessionHostRefusal('ambiguous', reason, recordPath, undefined, {
      pids: [4242, 4343],
      recoveryTarget: 'digest-1'
    })
    expect(asHostRefusal(ambiguous)).toEqual({
      code: 'ambiguous',
      message: reason,
      recordPath,
      pids: [4242, 4343],
      recoveryTarget: 'digest-1',
      canStartFresh: true
    })
    const named = (fields: object): Error => Object.assign(new Error(reason), { name: 'SessionHostRefusal' }, fields)
    expect(asHostRefusal(named({ code: 'ambiguous', recordPath, pids: [4242, '4343'], recoveryTarget: 7 }))).toEqual({
      code: 'ambiguous',
      message: reason,
      recordPath,
      canStartFresh: false
    })
  })

  it("reads the launcher's canStartFresh flag, and never offers a fresh start without a target to bind it to", () => {
    const unbound = new SessionHostRefusal('recovery-unbound', reason, recordPath)
    expect(unbound.canStartFresh).toBe(false)
    expect(asHostRefusal(unbound)).toMatchObject({ code: 'recovery-unbound', canStartFresh: false })
    const named = (fields: object): Error => Object.assign(new Error(reason), { name: 'SessionHostRefusal' }, fields)
    expect(asHostRefusal(named({ code: 'x', recordPath, recoveryTarget: 't', canStartFresh: false }))).toMatchObject({
      canStartFresh: false
    })
    expect(asHostRefusal(named({ code: 'x', recordPath, canStartFresh: true }))).toMatchObject({ canStartFresh: false })
    expect(asHostRefusal(named({ code: 'x', recordPath, recoveryTarget: 't' }))).toMatchObject({ canStartFresh: true })
  })

  it('treats anything else as an ordinary launcher error', () => {
    expect(asHostRefusal(new Error(reason))).toBeNull()
    expect(asHostRefusal(reason)).toBeNull()
    expect(asHostRefusal(undefined)).toBeNull()
    const named = (fields: object): Error => Object.assign(new Error(reason), { name: 'SessionHostRefusal' }, fields)
    expect(asHostRefusal(named({ code: 'host-unreachable' }))).toBeNull()
    expect(asHostRefusal(named({ recordPath }))).toBeNull()
    expect(asHostRefusal(named({ code: 7, recordPath }))).toBeNull()
    expect(asHostRefusal(Object.assign(new Error(reason), { code: 'host-unreachable', recordPath }))).toBeNull()
    expect(asHostRefusal(named({ code: 'host-unreachable', recordPath, pid: '4242' }))).toEqual({
      code: 'host-unreachable',
      message: reason,
      recordPath,
      canStartFresh: false
    })
  })
})

describe('hostRecoveryDialog', () => {
  const refusal: HostRefusalFacts = { code: 'identity-unknown', message: reason, recordPath, canStartFresh: true }

  it('shows the reason, the record path and three choices: retry, start fresh keeping the record, or quit', () => {
    const box = hostRecoveryDialog(refusal, logPath)
    expect(box.title).toBe('Session host unavailable')
    expect(box.message).toBe('Vibechemy could not connect to its terminal session host.')
    expect(box.detail).toContain(reason)
    expect(box.detail).toContain(`Record: ${recordPath}`)
    expect(box.detail).toContain(
      'Start fresh moves that record, intact, to session-host/quarantine and starts a new session host. Nothing is deleted.'
    )
    expect(box.detail).toContain(`Log: ${logPath}`)
    expect(box.buttons).toEqual(['Retry', 'Start fresh and keep the old record', 'Quit'])
    expect(box.defaultId).toBe(0)
    expect(box.cancelId).toBe(2)
    expect(box.detail).not.toMatch(/\bprocess\b|\bkill\b|\bstop\b|\bpid\b/i)
  })

  it('says that ending the verified host process ends its unreachable sessions, only when the pid is known', () => {
    const box = hostRecoveryDialog({ ...refusal, code: 'host-unreachable', pid: 4242 }, logPath)
    expect(box.detail).toContain(
      'Process 4242 is that session host. Ending that process ends its unreachable sessions.'
    )
    expect(box.detail.indexOf('Process 4242')).toBeGreaterThan(box.detail.indexOf(`Record: ${recordPath}`))
  })

  it('names every verified host when several authenticated, and says starting fresh leaves them running', () => {
    const box = hostRecoveryDialog({ ...refusal, code: 'ambiguous', pids: [4242, 4343, 4444] }, logPath)
    expect(box.detail).toContain('Processes 4242, 4343 and 4444 are session hosts that each proved they are ours.')
    expect(box.detail).toContain(
      'Start fresh moves their saved generations, intact, to session-host/quarantine and starts a new session host. ' +
        'It leaves those hosts and their sessions running. Nothing is deleted.'
    )
    expect(box.detail).not.toContain('Ending that process')
    expect(box.detail).not.toContain('moves that record')
    expect(hostRecoveryDialog({ ...refusal, code: 'ambiguous', pids: [4242, 4343] }, logPath).detail).toContain(
      'Processes 4242 and 4343 are session hosts that each proved they are ours.'
    )
    expect(box.buttons).toEqual(['Retry', 'Start fresh and keep the old record', 'Quit'])
  })
})

describe('hostRecoveryDialog for a refused restore request', () => {
  const refused: HostRefusalFacts = {
    code: 'credential-unusable',
    message: 'Restore the original, readable session host key at /data/session-host/token-0123456789ab first.',
    recordPath,
    canStartFresh: false,
    restoreId: '0123456789ab'
  }

  it('names the variable, says it applies to one start, and that Retry or a start without it runs the ordinary start', () => {
    const box = hostRecoveryDialog(refused, logPath)
    expect(box.detail).toBe(
      `${refused.message}\n\nRecord: ${recordPath}\n\n` +
        'This start was asked to restore generation 0123456789ab by MC_SESSION_HOST_RECOVERY=restore:0123456789ab. ' +
        'That variable applies to one start. Retry, or a start without the variable, runs the ordinary start without ' +
        'the restore request, which resumes any restore decision already recorded.\n\n' +
        `Log: ${logPath}`
    )
    expect(box.buttons).toEqual(['Retry', 'Quit'])
  })

  it('says nothing about a restore when none was requested', () => {
    expect(hostRecoveryDialog({ ...refused, restoreId: undefined }, logPath).detail).not.toContain(
      'MC_SESSION_HOST_RECOVERY'
    )
  })

  it('is never read off the error itself: only the boot loop knows a restore was requested', () => {
    const named = Object.assign(new Error('x'), {
      name: 'SessionHostRefusal',
      code: 'credential-unusable',
      recordPath,
      restoreId: '0123456789ab'
    })
    expect(asHostRefusal(named)).not.toHaveProperty('restoreId')
  })
})

describe('a pending restore', () => {
  const target = { id: '0123456789ab', pid: 4242, endpoint: '/data/session-host/0123456789ab.sock' }
  const unreachableMessage =
    'Restore target 0123456789ab (PID 4242, /data/session-host/0123456789ab.sock) does not answer. Retry waits for this target.'
  const unreachableError = (): SessionHostRefusal =>
    new SessionHostRefusal('restore-target-unreachable', unreachableMessage, recordPath, 4242, {
      restoreTarget: target,
      recovery: { abandonRestore: target.id },
      expectedRecovery: 'binding-1'
    })
  const committedMessage =
    'The decision to switch to 0123456789ab is recorded. The next start resumes it and checks that 0123456789ab still answers; if 0123456789ab is gone, the switch is undone.'
  const committed: HostRefusalFacts = {
    code: 'restore-committed-pending',
    message: committedMessage,
    recordPath,
    canStartFresh: false
  }
  const unreachable = (): HostRefusalFacts => asHostRefusal(unreachableError())!

  it("reads the target and the go-back recovery off the launcher's typed refusal", () => {
    expect(unreachable()).toEqual({
      code: 'restore-target-unreachable',
      message: unreachableMessage,
      recordPath,
      pid: 4242,
      canStartFresh: false,
      restoreTarget: target,
      abandon: { id: target.id, expectedRecovery: 'binding-1' }
    })
  })

  it('offers no go-back unless the target, the recovery and its binding are whole and agree', () => {
    const named = (fields: object): Error =>
      Object.assign(
        new Error('m'),
        { name: 'SessionHostRefusal', code: 'restore-target-unreachable', recordPath },
        fields
      )
    const whole = { restoreTarget: target, recovery: { abandonRestore: target.id }, expectedRecovery: 'b' }
    expect(asHostRefusal(named(whole))).toHaveProperty('abandon')
    for (const broken of [
      { ...whole, recovery: { abandonRestore: 'ffffffffffff' } },
      { ...whole, recovery: undefined },
      { ...whole, expectedRecovery: undefined },
      { ...whole, restoreTarget: { ...target, pid: '4242' } },
      { ...whole, restoreTarget: { ...target, id: 'XYZ' }, recovery: { abandonRestore: 'XYZ' } },
      { ...whole, restoreTarget: { ...target, endpoint: 7 } }
    ]) {
      const facts = asHostRefusal(named(broken))!
      expect(facts).not.toHaveProperty('abandon')
      expect(hostRecoveryChoices(facts).map((button) => button.choice)).toEqual(['retry', 'quit'])
    }
  })

  it('committed and pending: says the decision is recorded, with retry and quit only', () => {
    const box = hostRecoveryDialog({ ...committed, restoreId: '0123456789ab' }, logPath)
    expect(box.detail).toBe(
      `${committedMessage}\n\nRecord: ${recordPath}\n\n` +
        'The decision is recorded. Retry resumes it now; Quit leaves it for the next start.\n\n' +
        `Log: ${logPath}`
    )
    expect(box.detail).not.toMatch(/start without it|continue with the current host/)
    expect(box.buttons).toEqual(['Retry', 'Quit'])
    expect(box.cancelId).toBe(1)
  })

  it('target does not answer: names it, says Retry waits, and offers going back with the target kept', () => {
    const box = hostRecoveryDialog({ ...unreachable(), restoreId: '0123456789ab' }, logPath)
    expect(box.detail).toBe(
      `${unreachableMessage}\n\nRecord: ${recordPath}\n\n` +
        'Restore target 0123456789ab (PID 4242) does not answer. Retry waits for it. ' +
        'Go back to the previous host undoes the pending switch; if no earlier host is eligible, the next start begins a new host.\n' +
        'The target and its sessions are kept for a later restore with MC_SESSION_HOST_RECOVERY=restore:0123456789ab.\n\n' +
        `Log: ${logPath}`
    )
    expect(box.detail).not.toMatch(/Ending that process|start without it|continue with the current host/)
    expect(box.buttons).toEqual(['Retry', 'Go back to the previous host', 'Quit'])
    expect(box.cancelId).toBe(2)
  })

  it('maps the go-back button to abandon', async () => {
    expect(await chooseHostRecovery(unreachable(), { env: {}, logPath, ask: async () => 1 })).toBe('abandon')
    expect(await chooseHostRecovery(unreachable(), { env: {}, logPath, ask: async () => 2 })).toBe('quit')
    expect(await chooseHostRecovery(unreachable(), { env: {}, logPath, ask: async () => 0 })).toBe('retry')
  })

  it('has no headless go-back: an abandon-restore value refuses the start before any dialog', async () => {
    const ask = vi.fn(async () => 1)
    const env = { MC_SESSION_HOST_RECOVERY: 'abandon-restore:0123456789ab' }
    await expect(chooseHostRecovery(unreachable(), { env, logPath, ask })).rejects.toThrow(
      'MC_SESSION_HOST_RECOVERY must be "quarantine" or "restore:<id>"'
    )
    expect(ask).not.toHaveBeenCalled()
  })
})

describe('a committed decision with MC_SESSION_HOST_RECOVERY=quarantine set', () => {
  const held = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
  it.each([
    ['a recorded start fresh', committedFreshPending(recordPath, ['010101010101'], held)],
    ['a recorded rollback', committedRestorePending(recordPath, '020202020202', held, true)]
  ])('shows %s without the does-not-apply note', async (_case, error) => {
    const refusal = asHostRefusal(error)!
    const ask = vi.fn<(box: HostRecoveryDialog) => Promise<number>>(async () => 0)
    const env = { MC_SESSION_HOST_RECOVERY: 'quarantine' }
    expect(await chooseHostRecovery(refusal, { env, logPath, ask })).toBe('retry')
    expect(ask.mock.calls[0][0].detail).toBe(
      `${error.message}\n\nRecord: ${recordPath}\n\n` +
        'The decision is recorded. Retry resumes it now; Quit leaves it for the next start.\n\n' +
        `Log: ${logPath}`
    )
    expect(ask.mock.calls[0][0].buttons).toEqual(['Retry', 'Quit'])
  })
})

describe('dialog texts promise no outcome', () => {
  const PROMISES = [
    'continue with the current host',
    'selects the previous host again',
    'will complete at the next start',
    'completes at the next start',
    'the target still answers'
  ]
  const target = { id: '0123456789ab', pid: 4242, endpoint: '/data/x.sock' }
  const variants: HostRefusalFacts[] = (
    ['restore-committed-pending', 'restore-target-unreachable', 'credential-unusable', 'identity-unknown'] as const
  ).flatMap((code) =>
    [undefined, '0123456789ab'].flatMap((restoreId) =>
      [false, true].map((pending) => ({
        code,
        message: 'refused',
        recordPath,
        canStartFresh: false,
        ...(restoreId ? { restoreId } : {}),
        ...(pending ? { pid: 4242, restoreTarget: target, abandon: { id: target.id, expectedRecovery: 'b' } } : {})
      }))
    )
  )

  it.each(variants)('$code (restore $restoreId, target $restoreTarget.id) states only what is established', (facts) => {
    const box = hostRecoveryDialog(facts, logPath)
    const text = [box.title, box.message, box.detail, ...box.buttons].join('\n').toLowerCase()
    for (const promise of PROMISES) expect(text).not.toContain(promise)
  })
})

describe('hostRecoveryChoices', () => {
  const base: HostRefusalFacts = { code: 'identity-unknown', message: reason, recordPath, canStartFresh: true }

  it('offers retry, start fresh and quit for a refusal bound to a target', () => {
    expect(hostRecoveryChoices(base)).toEqual([
      { label: 'Retry', choice: 'retry' },
      { label: 'Start fresh and keep the old record', choice: 'quarantine' },
      { label: 'Quit', choice: 'quit' }
    ])
  })

  it('offers retry and quit only for an unbound refusal', () => {
    expect(hostRecoveryChoices({ ...base, code: 'recovery-unbound', canStartFresh: false })).toEqual([
      { label: 'Retry', choice: 'retry' },
      { label: 'Quit', choice: 'quit' }
    ])
  })
})

describe('hostRecoveryDialog for an unbound refusal', () => {
  const listMessage =
    'Could not use the set-aside list /data/session-host/set-aside.json. Check access or restore the list from a known copy. Moving it aside discards every set-aside decision.'
  const unbound: HostRefusalFacts = {
    code: 'archive-unavailable',
    message: listMessage,
    recordPath,
    canStartFresh: false
  }

  it("shows the launcher's message with retry and quit only, and says nothing about starting fresh", () => {
    const box = hostRecoveryDialog(unbound, logPath)
    expect(box.detail).toBe(`${listMessage}\n\nRecord: ${recordPath}\n\nLog: ${logPath}`)
    expect(box.buttons).toEqual(['Retry', 'Quit'])
    expect(box.defaultId).toBe(0)
    expect(box.cancelId).toBe(1)
    expect(hostRecoveryDialog({ ...unbound, pids: [4242, 4343] }, logPath).detail).not.toMatch(/start fresh/i)
  })

  it('maps its two buttons to retry and quit, never to a fresh start', async () => {
    expect(await chooseHostRecovery(unbound, { env: {}, logPath, ask: async () => 0 })).toBe('retry')
    expect(await chooseHostRecovery(unbound, { env: {}, logPath, ask: async () => 1 })).toBe('quit')
    expect(await chooseHostRecovery(unbound, { env: {}, logPath, ask: async () => 7 })).toBe('retry')
  })

  it('with MC_SESSION_HOST_RECOVERY=quarantine shows the dialog, saying the variable does not apply and why', async () => {
    const ask = vi.fn<(box: HostRecoveryDialog) => Promise<number>>(async () => 1)
    const env = { MC_SESSION_HOST_RECOVERY: 'quarantine' }
    expect(await chooseHostRecovery(unbound, { env, logPath, ask })).toBe('quit')
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0][0].detail).toBe(
      `${listMessage}\n\nRecord: ${recordPath}\n\n` +
        'MC_SESSION_HOST_RECOVERY=quarantine does not apply here: this refusal names no record that a fresh start ' +
        'could set aside, so nothing is set aside on its behalf.\n\n' +
        `Log: ${logPath}`
    )
    expect(ask.mock.calls[0][0].buttons).toEqual(['Retry', 'Quit'])
    expect(await chooseHostRecovery(unbound, { env, logPath, ask: async () => 0 })).toBe('retry')
  })

  it('says nothing about the variable when it is unset', () => {
    expect(hostRecoveryDialog(unbound, logPath).detail).not.toContain('MC_SESSION_HOST_RECOVERY')
  })
})

describe('chooseHostRecovery', () => {
  const refusal: HostRefusalFacts = {
    code: 'host-unreachable',
    message: reason,
    recordPath,
    pid: 4242,
    canStartFresh: true
  }

  it('maps the three buttons to retry, quarantine and quit', async () => {
    const ask = vi.fn(async () => 0)
    expect(await chooseHostRecovery(refusal, { env: {}, logPath, ask })).toBe('retry')
    expect(ask).toHaveBeenCalledWith(hostRecoveryDialog(refusal, logPath))
    expect(await chooseHostRecovery(refusal, { env: {}, logPath, ask: async () => 1 })).toBe('quarantine')
    expect(await chooseHostRecovery(refusal, { env: {}, logPath, ask: async () => 2 })).toBe('quit')
  })

  it('with MC_SESSION_HOST_RECOVERY=quarantine picks the second choice without a dialog', async () => {
    const ask = vi.fn(async () => 0)
    expect(await chooseHostRecovery(refusal, { env: { MC_SESSION_HOST_RECOVERY: 'quarantine' }, logPath, ask })).toBe(
      'quarantine'
    )
    expect(ask).not.toHaveBeenCalled()
  })

  it('asks when that variable requests a restore, and refuses a malformed value', async () => {
    const ask = vi.fn(async () => 0)
    expect(
      await chooseHostRecovery(refusal, { env: { MC_SESSION_HOST_RECOVERY: 'restore:0123456789ab' }, logPath, ask })
    ).toBe('retry')
    expect(ask).toHaveBeenCalledTimes(1)
    await expect(
      chooseHostRecovery(refusal, { env: { MC_SESSION_HOST_RECOVERY: 'yes' }, logPath, ask })
    ).rejects.toThrow('MC_SESSION_HOST_RECOVERY')
    expect(ask).toHaveBeenCalledTimes(1)
  })
})

describe('parseHostRecoveryEnv', () => {
  it('reads nothing, a fresh start, or a restore of one generation', () => {
    expect(parseHostRecoveryEnv({})).toEqual({ kind: 'none' })
    expect(parseHostRecoveryEnv({ MC_SESSION_HOST_RECOVERY: '' })).toEqual({ kind: 'none' })
    expect(parseHostRecoveryEnv({ MC_SESSION_HOST_RECOVERY: 'quarantine' })).toEqual({ kind: 'quarantine' })
    expect(parseHostRecoveryEnv({ MC_SESSION_HOST_RECOVERY: 'restore:0123456789ab' })).toEqual({
      kind: 'restore',
      id: '0123456789ab'
    })
  })

  it.each([
    'restore:',
    'restore:0123456789AB',
    'restore:0123456789a',
    'restore:0123456789abc',
    'restore:0123456789ag',
    'restore=0123456789ab',
    ' restore:0123456789ab',
    'restore:0123456789ab ',
    'abandon-restore:0123456789ab',
    'Quarantine',
    'yes'
  ])('refuses %j with a start-up error that names the variable, the value and the accepted forms', (value) => {
    expect(() => parseHostRecoveryEnv({ MC_SESSION_HOST_RECOVERY: value })).toThrow(
      `MC_SESSION_HOST_RECOVERY must be "quarantine" or "restore:<id>", where <id> is the twelve lowercase hex digits of a set-aside generation. It is ${JSON.stringify(value)}.`
    )
  })
})

describe('setAsideEvents', () => {
  it('gives one boot-log event per newly set-aside generation, with the exact variable that brings it back', () => {
    expect(setAsideEvents(['aaaaaaaaaaaa'], ['cccccccccccc', 'aaaaaaaaaaaa', 'bbbbbbbbbbbb'])).toEqual([
      {
        event: 'session-host-set-aside',
        id: 'bbbbbbbbbbbb',
        restore: 'MC_SESSION_HOST_RECOVERY=restore:bbbbbbbbbbbb',
        when: 'for one start'
      },
      {
        event: 'session-host-set-aside',
        id: 'cccccccccccc',
        restore: 'MC_SESSION_HOST_RECOVERY=restore:cccccccccccc',
        when: 'for one start'
      }
    ])
  })

  it('gives nothing when nothing new was set aside, or when either list could not be read', () => {
    expect(setAsideEvents(['aaaaaaaaaaaa'], ['aaaaaaaaaaaa'])).toEqual([])
    expect(setAsideEvents(['aaaaaaaaaaaa', 'bbbbbbbbbbbb'], ['aaaaaaaaaaaa'])).toEqual([])
    expect(setAsideEvents(null, ['aaaaaaaaaaaa'])).toEqual([])
    expect(setAsideEvents([], null)).toEqual([])
  })
})

describe('setAsideSummary', () => {
  const list = '/data/session-host/set-aside.json'
  const ids = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb', 'cccccccccccc', 'dddddddddddd', 'eeeeeeeeeeee']

  it('gives one bounded event: the count, the list, the variable form and the newest three ids', () => {
    const ages = new Map([
      ['aaaaaaaaaaaa', 100],
      ['bbbbbbbbbbbb', 500],
      ['cccccccccccc', 300],
      ['dddddddddddd', 400]
    ])
    expect(setAsideSummary(ids, ages, list)).toEqual({
      event: 'session-host-set-aside-list',
      count: 5,
      list,
      newest: 'bbbbbbbbbbbb,dddddddddddd,cccccccccccc',
      restore: 'MC_SESSION_HOST_RECOVERY=restore:<id>',
      when: 'for one start'
    })
  })

  it('stays bounded for a long list, ranks ids of unknown age last in id order, and says nothing for none', () => {
    const many = Array.from({ length: 5000 }, (_, i) => i.toString(16).padStart(12, '0'))
    const summary = setAsideSummary(many, new Map(), list)!
    expect(summary.count).toBe(5000)
    expect(summary.newest).toBe('000000000000,000000000001,000000000002')
    expect(JSON.stringify(summary).length).toBeLessThan(300)
    expect(setAsideSummary([], new Map(), list)).toBeNull()
  })
})
