/**
 * The account roster's saves, as the Settings page drives them: pure (no React, no IPC), every effect injected.
 *
 * - Every user action is ONE operation on one account id: add, remove, or change (a rename, a role). Typing is not an
 *   operation: it is shown, and written only when the field is left (a rename).
 * - One write at a time, in order. The roster an operation writes is built when its write goes out: the last
 *   ACKNOWLEDGED roster plus that operation. Every operation before it has been answered by then, so this is the
 *   acknowledged roster plus the operation in flight plus the queued ones plus this one, with each refused operation
 *   left out: a refused removal can never ride along in a later write, and a refused rename or role change goes back
 *   to the acknowledged value.
 * - What is shown is always: the acknowledged roster, plus the operation in flight, plus the queued operations, plus
 *   typing not saved yet. "saved" is shown only when nothing is in flight or queued and what is shown is the
 *   acknowledged roster.
 * - A name left blank goes back to the newest name known for that id (queued, then in flight, then acknowledged), which
 *   changes nothing, so nothing is written: a blank name is never written (the parser drops a blank-named
 *   row, which once purged its account).
 * - One message at a time and one timer: a new operation or a refusal replaces the message and cancels the timer of
 *   the one before. A refusal's sentence stays until the next operation is asked for; an operation asked for before the
 *   refusal and acknowledged after it does not replace it.
 * - After close() nothing is shown and no timer starts, but operations already asked for are still written, in order.
 */

export const ROSTER_SAVED_MESSAGE = 'saved — chips updated'
export const ROSTER_SAVED_MS = 2500

export interface RosterView<T> {
  roster: T[]
  message: string | null
}

export interface RosterSavesDeps<T> {
  /** The write to the main process; it rejects when the write is refused. */
  write: (roster: T[]) => Promise<void>
  show: (view: RosterView<T>) => void
  setTimer: (run: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
  /** The sentence to show for a refused write. */
  refusalText: (error: unknown) => string
}

/** One user action on one account id. */
export type RosterOperation<T extends { id: string }> =
  | { kind: 'add'; row: T }
  | { kind: 'remove'; id: string }
  | { kind: 'change'; id: string; patch: Partial<Omit<T, 'id'>> }

/** The roster with one operation applied. An operation on an id that is not there changes nothing. */
export function applyRosterOperation<T extends { id: string }>(roster: T[], op: RosterOperation<T>): T[] {
  switch (op.kind) {
    case 'add':
      return roster.some((row) => row.id === op.row.id) ? roster : [...roster, op.row]
    case 'remove':
      return roster.filter((row) => row.id !== op.id)
    case 'change':
      return roster.map((row) => (row.id === op.id ? { ...row, ...op.patch } : row))
  }
}

interface InFlight<T extends { id: string }> {
  op: RosterOperation<T>
  /** What the write carries: the acknowledged roster plus this operation. */
  roster: T[]
}

export class RosterSaves<T extends { id: string; label: string }> {
  private acknowledged: T[]
  private inflight: InFlight<T> | null = null
  private queue: RosterOperation<T>[] = []
  /** Names typed and not saved yet, by account id. */
  private typing = new Map<string, string>()
  private message: string | null = null
  private timer: unknown = null
  /** A refusal's sentence is up: it stays until the next operation is asked for. */
  private held = false
  private closed = false

  constructor(
    saved: T[],
    private deps: RosterSavesDeps<T>
  ) {
    this.acknowledged = saved
  }

  view(): RosterView<T> {
    const base = this.queue.reduce(applyRosterOperation, this.inflight?.roster ?? this.acknowledged)
    const roster = this.typing.size
      ? base.map((row) => {
          const typed = this.typing.get(row.id)
          return typed === undefined ? row : { ...row, label: typed }
        })
      : base
    return { roster, message: this.message }
  }

  /** Typing in a name: shown, nothing is written. */
  type(id: string, label: string): void {
    if (this.closed) return
    this.typing.set(id, label)
    this.publish()
  }

  /** The name field is left: its name is written, or, when blank, the newest known name is shown again. */
  rename(id: string, label: string): void {
    this.change(id, { label } as Partial<Omit<T, 'id'>>)
  }

  /** A change to one account (a rename, a role). A blank name in it is dropped: the row keeps its newest name. */
  change(id: string, patch: Partial<Omit<T, 'id'>>): void {
    if (this.closed) return
    let next = patch
    if ('label' in patch) {
      this.typing.delete(id)
      const label = (patch as { label?: unknown }).label
      if (typeof label !== 'string' || !label.trim()) {
        next = { ...patch }
        delete (next as { label?: unknown }).label
      }
    }
    // Only a blank name, which changes nothing: show the name again and write nothing.
    if (Object.keys(next).length === 0) return this.publish()
    this.ask({ kind: 'change', id, patch: next })
  }

  add(row: T): void {
    if (this.closed || !row.label.trim()) return
    this.ask({ kind: 'add', row })
  }

  remove(id: string): void {
    if (this.closed) return
    this.typing.delete(id)
    this.ask({ kind: 'remove', id })
  }

  /** Any other message (a sign-in pane opened, an identity refresh): it replaces the one shown and stays. */
  say(message: string | null): void {
    if (this.closed) return
    this.stopTimer()
    this.message = message
    this.publish()
  }

  close(): void {
    this.closed = true
    this.stopTimer()
  }

  private ask(op: RosterOperation<T>): void {
    this.held = false
    this.queue.push(op)
    this.say(null)
    this.pump()
  }

  private pump(): void {
    if (this.inflight) return
    const op = this.queue.shift()
    if (!op) return
    const write: InFlight<T> = { op, roster: applyRosterOperation(this.acknowledged, op) }
    this.inflight = write
    let answer: Promise<void>
    try {
      answer = this.deps.write(write.roster)
    } catch (error) {
      answer = Promise.reject(error)
    }
    answer.then(
      () => this.answered(write, null),
      (error: unknown) => this.answered(write, error ?? new Error('refused'))
    )
  }

  private answered(write: InFlight<T>, error: unknown): void {
    this.inflight = null
    if (!error) this.acknowledged = write.roster
    if (!this.closed) {
      if (error) {
        // The refused operation alone is dropped: what is shown is rebuilt without it.
        this.held = true
        this.say(this.deps.refusalText(error))
      } else if (!this.held && this.queue.length === 0 && sameRows(this.view().roster, this.acknowledged)) {
        this.say(ROSTER_SAVED_MESSAGE)
        this.timer = this.deps.setTimer(() => {
          this.timer = null
          this.say(null)
        }, ROSTER_SAVED_MS)
      } else this.publish()
    }
    this.pump()
  }

  private stopTimer(): void {
    if (this.timer !== null) this.deps.clearTimer(this.timer)
    this.timer = null
  }

  private publish(): void {
    if (!this.closed) this.deps.show(this.view())
  }
}

function sameRows<T>(a: T[], b: T[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}
