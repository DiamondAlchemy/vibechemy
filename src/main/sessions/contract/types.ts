/** What to run in a session: an executable and its arguments, never a shell string. */
export interface Launch {
  file: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

export interface Size {
  cols: number
  rows: number
}

/** The ID survives a respawn. The PID belongs to the program or its launching shell and may be absent after exit. */
export interface Identity {
  id: string
  pid: number | null
}

/**
 * Requirements every backend must meet but a given backend is known not to; see `knownGaps` in
 * `defineSessionBackendContract`. One id can cover several tests that share one difference.
 */
export type ContractGap =
  | 'b.deadLine'
  | 'c.reason'
  | 'd.scrollRegion'
  | 'f.refusedMessage'
  | 'f.refusedZero'
  | 'j.smallestSize'

/** A live client of one session: the current screen, then live output; what it writes is typed. */
export interface Viewer {
  onData(listener: (data: string) => void): void
  write(data: string): void
  resize(size: Size): void
  close(): void
}

/**
 * The session backend as Vibechemy relies on it, with nothing tmux-specific in it.
 * A session keeps its startup output after its program dies until `release` is called.
 */
export interface ContractBackend {
  create(name: string, launch: Launch, size: Size): Promise<void>
  release(name: string): Promise<void>
  respawn(name: string, launch: Launch): Promise<void>
  kill(name: string): Promise<void>
  identity(name: string): Promise<Identity | null>
  has(name: string): Promise<boolean>
  isLive(name: string): Promise<boolean>
  /** The names of sessions whose program is running. */
  census(): Promise<string[]>
  paste(name: string, text: string): Promise<void>
  key(name: string, keyName: string): Promise<void>
  capture(name: string, historyLines: number): Promise<string>
  openViewer(name: string, size: Size): Promise<Viewer>
  dispose(): Promise<void>
}
