export type SessionHostRefusalCode =
  | 'host-unreachable'
  | 'identity-unknown'
  | 'ambiguous'
  | 'recovery-unbound'
  | 'record-damaged' // Earlier launchers emitted this code. Current boots quarantine the record and scan.
  | 'credential-unusable'
  | 'archive-unavailable'
  | 'restore-committed-pending'
  | 'restore-target-unreachable'

interface RestoreRecovery {
  restoreTarget: { id: string; pid: number; endpoint: string }
  recovery: { abandonRestore: string }
  expectedRecovery: string
}

/** A saved or discovered generation prevents automatic boot. */
export class SessionHostRefusal extends Error {
  readonly canStartFresh: boolean
  readonly pids?: readonly number[]
  readonly recoveryTarget?: string
  readonly restoreTarget?: RestoreRecovery['restoreTarget']
  readonly recovery?: RestoreRecovery['recovery']
  readonly expectedRecovery?: string
  constructor(
    readonly code: SessionHostRefusalCode,
    message: string,
    readonly recordPath: string,
    /** BOOT may explain that ending this verified process ends its unreachable sessions. */
    readonly pid?: number,
    options?: ErrorOptions & Partial<RestoreRecovery> & { pids?: readonly number[]; recoveryTarget?: string }
  ) {
    super(message, options)
    this.name = 'SessionHostRefusal'
    this.restoreTarget = options?.restoreTarget
    this.recovery = options?.recovery
    this.expectedRecovery = options?.expectedRecovery
    this.pids = options?.pids
    this.recoveryTarget = options?.recoveryTarget
    this.canStartFresh = this.recoveryTarget !== undefined
  }
}

export function committedRestorePending(
  recordPath: string,
  id: string,
  cause: unknown,
  rollingBack = false
): SessionHostRefusal {
  const decision = rollingBack
    ? `The decision to undo the switch to ${id} is recorded. The next start resumes the rollback and checks which host is eligible.`
    : `The decision to switch to ${id} is recorded. The next start resumes it and checks that ${id} still answers. If the target is gone, the switch is undone.`
  return new SessionHostRefusal(
    'restore-committed-pending',
    `${decision} Keep the restore files and retry. ${cause instanceof Error ? cause.message : cause}`,
    recordPath,
    undefined,
    { cause }
  )
}

export function committedFreshPending(record: string, ids: string[], cause: unknown): SessionHostRefusal {
  return new SessionHostRefusal(
    'restore-committed-pending',
    `Start Fresh is recorded. Set-aside generations: ${ids.join(', ')}. The next start finishes moving their saved files and starts a new host if no other eligible host answers. To bring one back, use ${ids.map((id) => 'restore:' + id).join(' or ')}. ${String(cause)}`,
    record,
    undefined,
    { cause }
  )
}
