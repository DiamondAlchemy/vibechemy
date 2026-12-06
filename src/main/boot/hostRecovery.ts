/**
 * The recovery choice offered when the session host launcher refuses a saved generation: retry,
 * start fresh with the old record kept in quarantine, or quit. The launcher stays a lazily loaded host
 * module, so its typed refusal is recognised here by its name and fields, never by importing the
 * class. A refusal bound to no target offers retry and quit only. `MC_SESSION_HOST_RECOVERY=quarantine`
 * picks the fresh start, where one is offered, for runs with no one to ask.
 * Only the host backend reaches this; packaged macOS on tmux never does.
 */
import type { MessageBoxOptions } from 'electron'
import type { SessionHostRefusalCode } from '../sessionhost/launcher'
import type { BootFields } from './bootLog'

export interface HostRefusalFacts {
  code: SessionHostRefusalCode
  message: string
  recordPath: string
  /** Set only when the launcher verified the process as the recorded session host. */
  pid?: number
  /** Every session host that authenticated, when more than one did. */
  pids?: number[]
  /** What the operator is shown; a fresh start passes it back so the launcher acts on that state only. */
  recoveryTarget?: string
  /** False for a refusal bound to no target: the dialog offers retry and quit only. */
  canStartFresh: boolean
  /** Set by the boot loop when the refused start carried a restore request from the environment. */
  restoreId?: string
  /** The restore target that does not answer. */
  restoreTarget?: { id: string; pid: number; endpoint: string }
  /** Going back to the previous host, bound to the pending restore the operator is shown. */
  abandon?: { id: string; expectedRecovery: string }
}

export type HostRecoveryChoice = 'retry' | 'quarantine' | 'abandon' | 'quit'

export interface HostRecoveryButton {
  label: string
  choice: HostRecoveryChoice
}

export function hostRecoveryChoices(refusal: HostRefusalFacts): HostRecoveryButton[] {
  return [
    { label: 'Retry', choice: 'retry' },
    ...(refusal.canStartFresh ? [{ label: 'Start fresh and keep the old record', choice: 'quarantine' as const }] : []),
    ...(refusal.abandon ? [{ label: 'Go back to the previous host', choice: 'abandon' as const }] : []),
    { label: 'Quit', choice: 'quit' }
  ]
}

/** The operator chose to quit from the recovery dialog; boot ends without a further error. */
export class HostRecoveryQuit extends Error {
  constructor() {
    super('The operator chose to quit at the session host recovery dialog.')
    this.name = 'HostRecoveryQuit'
  }
}

const GENERATION_ID = /^[0-9a-f]{12}$/

function asRestoreTarget(value: unknown): HostRefusalFacts['restoreTarget'] {
  const { id, pid, endpoint } = (value ?? {}) as Record<string, unknown>
  return typeof id === 'string' && GENERATION_ID.test(id) && typeof pid === 'number' && typeof endpoint === 'string'
    ? { id, pid, endpoint }
    : undefined
}

export function asHostRefusal(error: unknown): HostRefusalFacts | null {
  if (!(error instanceof Error) || error.name !== 'SessionHostRefusal') return null
  const { code, recordPath, pid, pids, recoveryTarget, canStartFresh, restoreTarget, recovery, expectedRecovery } =
    error as Error & Record<string, unknown>
  if (typeof code !== 'string' || typeof recordPath !== 'string') return null
  const target = asRestoreTarget(restoreTarget)
  const abandonId = (recovery as { abandonRestore?: unknown } | undefined)?.abandonRestore
  return {
    code: code as SessionHostRefusalCode,
    message: error.message,
    recordPath,
    ...(typeof pid === 'number' ? { pid } : {}),
    ...(Array.isArray(pids) && pids.every((p) => typeof p === 'number') ? { pids: [...pids] } : {}),
    ...(typeof recoveryTarget === 'string' ? { recoveryTarget } : {}),
    canStartFresh: canStartFresh !== false && typeof recoveryTarget === 'string',
    ...(target ? { restoreTarget: target } : {}),
    ...(target && abandonId === target.id && typeof expectedRecovery === 'string'
      ? { abandon: { id: target.id, expectedRecovery } }
      : {})
  }
}

function listPids(pids: number[]): string {
  return pids.length < 2 ? pids.join('') : `${pids.slice(0, -1).join(', ')} and ${pids[pids.length - 1]}`
}

export type HostRecoveryDialog = MessageBoxOptions & { detail: string; buttons: string[] }

function pendingRestoreText(refusal: HostRefusalFacts): string | null {
  if (refusal.code === 'restore-committed-pending')
    return 'The decision is recorded. Retry resumes it now; Quit leaves it for the next start.\n\n'
  if (refusal.code !== 'restore-target-unreachable') return null
  const target = refusal.restoreTarget
  const named = target ? `Restore target ${target.id} (PID ${target.pid})` : 'The restore target'
  const back = refusal.abandon
    ? ' Go back to the previous host undoes the pending switch; if no earlier host is eligible, the next start begins a new host.\n' +
      'The target and its sessions are kept for a later restore with ' +
      `MC_SESSION_HOST_RECOVERY=restore:${refusal.abandon.id}.\n\n`
    : '\n\n'
  return `${named} does not answer. Retry waits for it.${back}`
}

/** `quarantineRequested`: MC_SESSION_HOST_RECOVERY=quarantine is set and could not apply to this refusal. */
export function hostRecoveryDialog(
  refusal: HostRefusalFacts,
  logPath: string,
  quarantineRequested = false
): HostRecoveryDialog {
  const pending = pendingRestoreText(refusal)
  const several = refusal.pids !== undefined && refusal.pids.length > 1
  const owner = several
    ? `Processes ${listPids(refusal.pids!)} are session hosts that each proved they are ours.\n\n`
    : refusal.pid === undefined
      ? ''
      : `Process ${refusal.pid} is that session host. Ending that process ends its unreachable sessions.\n\n`
  const fresh = !refusal.canStartFresh
    ? ''
    : several
      ? 'Start fresh moves their saved generations, intact, to session-host/quarantine and starts a new session host. ' +
        'It leaves those hosts and their sessions running. Nothing is deleted.\n\n'
      : 'Start fresh moves that record, intact, to session-host/quarantine and starts a new session host. ' +
        'Nothing is deleted.\n\n'
  const restore =
    refusal.restoreId === undefined
      ? ''
      : `This start was asked to restore generation ${refusal.restoreId} by MC_SESSION_HOST_RECOVERY=restore:${refusal.restoreId}. ` +
        'That variable applies to one start. Retry, or a start without the variable, runs the ordinary start without ' +
        'the restore request, which resumes any restore decision already recorded.\n\n'
  // A committed decision may itself be the fresh start the variable asked for; its message says what is set aside.
  const unused =
    quarantineRequested && refusal.code !== 'restore-committed-pending'
      ? 'MC_SESSION_HOST_RECOVERY=quarantine does not apply here: this refusal names no record that a fresh start ' +
        'could set aside, so nothing is set aside on its behalf.\n\n'
      : ''
  const buttons = hostRecoveryChoices(refusal)
  return {
    type: 'warning',
    title: 'Session host unavailable',
    message: 'Vibechemy could not connect to its terminal session host.',
    detail: `${refusal.message}\n\nRecord: ${refusal.recordPath}\n\n${pending ?? owner + restore}${fresh}${unused}Log: ${logPath}`,
    buttons: buttons.map((button) => button.label),
    defaultId: 0,
    cancelId: buttons.findIndex((button) => button.choice === 'quit'),
    noLink: true
  }
}

export type HostRecoveryRequest = { kind: 'none' } | { kind: 'quarantine' } | { kind: 'restore'; id: string }

/** Reads `MC_SESSION_HOST_RECOVERY`; a value that is set but not one of its two forms stops the start. */
export function parseHostRecoveryEnv(env: NodeJS.ProcessEnv): HostRecoveryRequest {
  const value = env.MC_SESSION_HOST_RECOVERY
  if (value === undefined || value === '') return { kind: 'none' }
  if (value === 'quarantine') return { kind: 'quarantine' }
  const restore = /^restore:([0-9a-f]{12})$/.exec(value)
  if (restore) return { kind: 'restore', id: restore[1] }
  throw new Error(
    'MC_SESSION_HOST_RECOVERY must be "quarantine" or "restore:<id>", where <id> is the twelve lowercase hex digits ' +
      `of a set-aside generation. It is ${JSON.stringify(value)}.`
  )
}

/** One boot-log event per generation set aside between the two reads of the launcher's list. */
export function setAsideEvents(before: readonly string[] | null, after: readonly string[] | null): BootFields[] {
  if (!before || !after) return []
  return after
    .filter((id) => !before.includes(id))
    .sort()
    .map((id) => ({
      event: 'session-host-set-aside',
      id,
      restore: `MC_SESSION_HOST_RECOVERY=restore:${id}`,
      when: 'for one start'
    }))
}

const SUMMARY_NEWEST = 3

/**
 * One bounded boot-log event naming what is set aside at a start, so a boot interrupted between
 * setting a generation aside and logging it still leaves the way back in the log. Newest first by
 * `ages` (milliseconds); ids of unknown age rank last, in id order.
 */
export function setAsideSummary(
  ids: readonly string[],
  ages: ReadonlyMap<string, number>,
  listPath: string
): BootFields | null {
  if (!ids.length) return null
  const newest = [...ids]
    .sort((a, b) => (ages.get(b) ?? -Infinity) - (ages.get(a) ?? -Infinity) || a.localeCompare(b))
    .slice(0, SUMMARY_NEWEST)
  return {
    event: 'session-host-set-aside-list',
    count: ids.length,
    list: listPath,
    newest: newest.join(','),
    restore: 'MC_SESSION_HOST_RECOVERY=restore:<id>',
    when: 'for one start'
  }
}

export interface ChooseHostRecoveryOptions {
  env: NodeJS.ProcessEnv
  logPath: string
  /** Shows the dialog and resolves to the index of the button pressed. */
  ask: (box: HostRecoveryDialog) => Promise<number>
}

export async function chooseHostRecovery(
  refusal: HostRefusalFacts,
  options: ChooseHostRecoveryOptions
): Promise<HostRecoveryChoice> {
  const quarantine = parseHostRecoveryEnv(options.env).kind === 'quarantine'
  if (quarantine && refusal.canStartFresh) return 'quarantine'
  const answer = await options.ask(hostRecoveryDialog(refusal, options.logPath, quarantine))
  return hostRecoveryChoices(refusal)[answer]?.choice ?? 'retry'
}
