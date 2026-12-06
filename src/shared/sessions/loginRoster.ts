import type { SessionRecord } from '../types'
import { liveLoginCounts } from './sharedLogins'

export class LoginRosterCache {
  private snapshot: { rows: SessionRecord[]; counts: Record<string, number> } = { rows: [], counts: {} }
  private valid = false
  constructor(private read: () => SessionRecord[]) {}
  invalidate(): void {
    this.valid = false
  }
  refresh(): typeof this.snapshot {
    try {
      const rows = this.read()
      this.snapshot = { rows, counts: liveLoginCounts(rows) }
    } catch {
      /* Last successful counts remain usable; identity reads must not depend on tmux. */
    }
    this.valid = true
    return this.snapshot
  }
  get(): typeof this.snapshot {
    return this.valid ? this.snapshot : this.refresh()
  }
}

export class LoginSnapshotChanges {
  private last = ''
  changed(
    rows: {
      id: string
      email: string | null
      livePaneCount: number
      unverified?: boolean
      verifying?: boolean
      refreshPending?: boolean
    }[]
  ): boolean {
    const next = JSON.stringify(
      rows
        .map((r) => [r.id, r.email, r.livePaneCount, !!r.verifying, !!r.unverified, !!r.refreshPending])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    )
    if (next === this.last) return false
    this.last = next
    return true
  }
}
