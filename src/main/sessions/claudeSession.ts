import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_SESSION_UUID } from '@shared/sessions/claudeSwitch'
export interface ProcessIdentity {
  pid: number
  ppid: number
  startedAt: number
}
export interface ClaudeSessionEvidence {
  sessionId: string | null
  state: 'working' | 'idle' | 'waiting' | 'unknown'
  waitingFor?: string
  lastActivityAt?: string
  paneName?: string
  pid?: number
}
const unknown = (): ClaudeSessionEvidence => ({ sessionId: null, state: 'unknown' })

function isoTime(value: unknown): string | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

/** The first registry-bearing generation of descendants is the main CLI; its children may be
 * subagents. Never scan a cwd's newest transcript or trust a launch UUID after /clear. */
export async function discoverClaudeSession(
  root: number,
  processes: ProcessIdentity[],
  read: (pid: number) => Promise<string | null>
): Promise<ClaudeSessionEvidence> {
  let generation = processes.filter((p) => p.pid === root)
  const seen = new Set<number>()
  for (let depth = 0; generation.length && depth < 8; depth++) {
    const found: ClaudeSessionEvidence[] = []
    for (const p of generation) {
      if (seen.has(p.pid)) return unknown()
      seen.add(p.pid)
      const raw = await read(p.pid)
      if (raw === null) continue
      try {
        const r = JSON.parse(raw)
        if (
          r.pid !== p.pid ||
          !Number.isFinite(p.startedAt) ||
          !Number.isFinite(r.startedAt) ||
          r.startedAt < p.startedAt ||
          !CLAUDE_SESSION_UUID.test(r.sessionId ?? '')
        )
          return unknown()
        found.push({
          pid: p.pid,
          sessionId: r.sessionId,
          state:
            r.status === 'busy'
              ? 'working'
              : r.status === 'idle'
                ? 'idle'
                : ['waiting', 'waiting_for_input'].includes(r.status)
                  ? 'waiting'
                  : 'unknown',
          ...(typeof r.waitingFor === 'string' ? { waitingFor: r.waitingFor.slice(0, 160) } : {}),
          lastActivityAt: isoTime(r.statusUpdatedAt) ?? isoTime(r.updatedAt),
          ...(typeof r.name === 'string' ? { paneName: r.name } : {})
        })
      } catch {
        return unknown()
      }
    }
    if (found.length) return found.length === 1 ? found[0] : unknown()
    // Windows never re-parents orphans and reuses pids: a child older than its parent is not its child.
    const parents = new Map(generation.map((p) => [p.pid, p.startedAt]))
    generation = processes.filter((p) => {
      const parentStartedAt = parents.get(p.ppid)
      return (
        parentStartedAt !== undefined &&
        Number.isFinite(parentStartedAt) &&
        Number.isFinite(p.startedAt) &&
        p.startedAt >= parentStartedAt
      )
    })
  }
  return unknown()
}

const pexec = promisify(execFile)
/** UUID names are stable across CLI cwd encodings; shared projects may be a directory link. */
export async function hasClaudeTranscript(configDir: string, id: string): Promise<boolean> {
  if (!CLAUDE_SESSION_UUID.test(id)) throw new Error('Invalid Claude conversation UUID')
  const root = join(configDir, 'projects')
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const found = await fs.stat(join(root, entry.name, `${id}.jsonl`)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (found?.isFile()) return true
  }
  return false
}
/** Process metadata only: no argv or environment (either can contain credentials). */
export async function readProcessIdentities(
  platform: NodeJS.Platform = process.platform,
  run: typeof pexec = pexec
): Promise<ProcessIdentity[]> {
  if (platform === 'win32') {
    // One query for the whole table; a cold CIM provider can take seconds (launcher budget).
    // Loaded on demand so the runner stays its own chunk, shared with the lazy host launcher.
    const { windowsPowerShell } = await import('./windowsPowerShell')
    const stdout = await windowsPowerShell(
      "Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().ToString('o', [Globalization.CultureInfo]::InvariantCulture) }",
      15000,
      run
    )
    return stdout.split(/\r?\n/).flatMap((line) => {
      const m = line.trim().match(/^(\d+) (\d+) (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)$/)
      return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), startedAt: Date.parse(m[3]) }] : []
    })
  }
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,lstart='], {
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, LC_ALL: 'C' }
  })
  return stdout.split('\n').flatMap((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), startedAt: Date.parse(m[3]) }] : []
  })
}

export async function readClaudeSession(
  rootPid: number,
  configDir: string,
  processes?: ProcessIdentity[]
): Promise<ClaudeSessionEvidence> {
  try {
    return await discoverClaudeSession(rootPid, processes ?? (await readProcessIdentities()), async (pid) => {
      const file = join(configDir, 'sessions', `${pid}.json`)
      const fh = await fs.open(file, 'r').catch(() => null)
      if (!fh) return null
      try {
        const st = await fh.stat()
        if (!st.isFile() || st.size > 32 * 1024) return ''
        return await fh.readFile('utf8')
      } finally {
        await fh.close()
      }
    })
  } catch {
    return unknown()
  }
}

export function claudeInterruptionMessage(evidence: ClaudeSessionEvidence): string {
  if (evidence.state === 'waiting')
    return `This pane is waiting for your answer: ${evidence.waitingFor || 'dialog open'}. Switching accounts will interrupt it.`
  return evidence.state === 'working'
    ? 'This pane is mid-turn. Switching accounts will interrupt its work.'
    : 'This pane’s turn state is unknown. Switching accounts may interrupt its work.'
}
