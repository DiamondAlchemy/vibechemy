import { describe, expect, it } from 'vitest'
import { discoverClaudeSession } from './claudeSession'

const id = 'ab222222-2222-4222-8222-222222222222'
const changed = 'ab333333-3333-4333-8333-333333333333'
const processes = [
  { pid: 100, ppid: 1, startedAt: 1000 },
  { pid: 101, ppid: 100, startedAt: 1000 },
  { pid: 102, ppid: 101, startedAt: 2000 },
  { pid: 200, ppid: 1, startedAt: 1000 }
]
const record = (pid: number, sessionId = id, startedAt = 1200): string =>
  JSON.stringify({ pid, sessionId, startedAt, status: 'idle' })
describe('PID-bound Claude session discovery', () => {
  it('reads only the pane process tree; a sibling in the same cwd cannot win', async () => {
    const reads: number[] = []
    const r = await discoverClaudeSession(100, processes, async (pid) => {
      reads.push(pid)
      return pid === 101 ? record(pid) : pid === 200 ? record(pid, changed) : null
    })
    expect(r).toMatchObject({ sessionId: id, pid: 101, state: 'idle' })
    expect(reads).not.toContain(200)
  })
  it('takes the current registry id after clear/resume instead of the launch id', async () => {
    expect(
      await discoverClaudeSession(100, processes, async (pid) => (pid === 101 ? record(pid, changed) : null))
    ).toMatchObject({ sessionId: changed })
  })
  it('ignores subagents when the parent has a registry record', async () => {
    expect(
      await discoverClaudeSession(100, processes, async (pid) =>
        pid === 101 ? record(pid) : pid === 102 ? record(pid, changed, 2200) : null
      )
    ).toMatchObject({ sessionId: id })
  })
  it.each(['missing', 'malformed', 'wrong-pid', 'reused-pid', 'invalid-id', 'ambiguous'])(
    'falls back safely for %s evidence',
    async (kind) => {
      const ps = kind === 'ambiguous' ? [...processes, { pid: 103, ppid: 100, startedAt: 1000 }] : processes
      const r = await discoverClaudeSession(100, ps, async (pid) => {
        if (kind === 'ambiguous' && [101, 103].includes(pid)) return record(pid)
        if (pid !== 101) return null
        return kind === 'malformed'
          ? '{'
          : kind === 'wrong-pid'
            ? record(999)
            : kind === 'reused-pid'
              ? record(pid, id, 0)
              : kind === 'invalid-id'
                ? record(pid, '../other')
                : null
      })
      expect(r.sessionId).toBeNull()
      expect(r.state).toBe('unknown')
    }
  )
  it('exposes busy state for the interruption confirmation', async () => {
    expect(
      await discoverClaudeSession(100, processes, async (pid) =>
        pid === 101 ? JSON.stringify({ pid, sessionId: id, startedAt: 1200, status: 'busy' }) : null
      )
    ).toMatchObject({ state: 'working' })
  })
})

it('walks a macOS tree whose children start in the same second as their parent or later', async () => {
  // ps lstart has one-second resolution, so a child often shows its parent's exact start time.
  const tree = [
    { pid: 500, ppid: 1, startedAt: 10_000 },
    { pid: 501, ppid: 500, startedAt: 10_000 },
    { pid: 502, ppid: 501, startedAt: 11_000 }
  ]
  const reads: number[] = []
  const r = await discoverClaudeSession(500, tree, async (pid) => {
    reads.push(pid)
    return pid === 502 ? record(pid, id, 11_200) : null
  })
  expect(r).toMatchObject({ sessionId: id, pid: 502, state: 'idle' })
  expect(reads).toEqual([500, 501, 502])
})

it('does not follow a reused parent pid to an older, unrelated Claude', async () => {
  // Windows never re-parents orphans: 44000 keeps the dead parent's pid, which the new pane now holds.
  const other = '11111111-1111-4111-8111-111111111111'
  const tree = [
    { pid: 19136, ppid: 29068, startedAt: 5000 },
    { pid: 44000, ppid: 19136, startedAt: 1000 }
  ]
  const reads: number[] = []
  const r = await discoverClaudeSession(19136, tree, async (pid) => {
    reads.push(pid)
    return pid === 44000 ? JSON.stringify({ pid, sessionId: other, startedAt: 1200, status: 'idle', name: 'x' }) : null
  })
  expect(r).toEqual({ sessionId: null, state: 'unknown' })
  expect(reads).toEqual([19136])
})

it.each([NaN, Infinity])(
  'does not follow children of a parent whose start time is not finite (%s)',
  async (startedAt) => {
    const tree = [
      { pid: 100, ppid: 1, startedAt },
      { pid: 101, ppid: 100, startedAt: 1000 }
    ]
    const r = await discoverClaudeSession(100, tree, async (pid) => (pid === 101 ? record(pid) : null))
    expect(r).toEqual({ sessionId: null, state: 'unknown' })
  }
)

it('treats waiting dialogs as an interruption and preserves their reason', async () => {
  const r = await discoverClaudeSession(100, processes, async (pid) =>
    pid === 101
      ? JSON.stringify({ pid, sessionId: id, startedAt: 1200, status: 'waiting', waitingFor: 'permission prompt' })
      : null
  )
  expect(r).toMatchObject({ state: 'waiting', waitingFor: 'permission prompt' })
})

it.each([
  [2000, 3000, '1970-01-01T00:00:02.000Z'],
  [undefined, '2026-10-14T01:00:00Z', '2026-10-14T01:00:00.000Z'],
  ['invalid', 3000, '1970-01-01T00:00:03.000Z'],
  [null, null, undefined]
])('exposes validated activity times and registry names', async (statusUpdatedAt, updatedAt, expected) => {
  const result = await discoverClaudeSession(100, processes, async (pid) =>
    pid === 101
      ? JSON.stringify({
          pid,
          sessionId: id,
          startedAt: 1200,
          status: 'idle',
          statusUpdatedAt,
          updatedAt,
          name: 'reviewer'
        })
      : null
  )
  expect(result.lastActivityAt).toBe(expected)
  expect(result.paneName).toBe('reviewer')
})
