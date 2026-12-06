import { describe, expect, it } from 'vitest'
import { ROSTER_SAVED_MESSAGE, ROSTER_SAVED_MS, RosterSaves, type RosterView } from './rosterSaves'

interface Row {
  id: string
  label: string
  role: string
}
const work: Row = { id: 'p1', label: 'Work', role: 'orchestrator' }
const home: Row = { id: 'p2', label: 'Home', role: 'orchestrator' }
const refusal = 'Cannot remove the account "Work" (p1) yet: it has 1 pane running or starting.'

interface Write {
  roster: Row[]
  ack: () => Promise<void>
  refuse: () => Promise<void>
}

/** A harness with a hand-driven clock and writes the test answers one by one. */
function harness(saved: Row[] = [work, home]): {
  saves: RosterSaves<Row>
  shown: () => RosterView<Row>
  writes: Write[]
  tick: (ms: number) => void
  timers: () => number
} {
  let view: RosterView<Row> = { roster: saved, message: null }
  let now = 0
  const timers: { at: number; run: () => void; id: number }[] = []
  let ids = 0
  const writes: Write[] = []
  return {
    saves: new RosterSaves<Row>(saved, {
      write: (roster) =>
        new Promise<void>((resolve, reject) => {
          const settle = async (fn: () => void): Promise<void> => {
            fn()
            // Let the module's reply handler run.
            for (let i = 0; i < 5; i++) await Promise.resolve()
          }
          writes.push({
            roster,
            ack: () => settle(resolve),
            refuse: () => settle(() => reject(new Error(refusal)))
          })
        }),
      show: (next) => {
        view = next
      },
      setTimer: (run, ms) => {
        const id = ++ids
        timers.push({ at: now + ms, run, id })
        return id
      },
      clearTimer: (id) => {
        const at = timers.findIndex((t) => t.id === id)
        if (at >= 0) timers.splice(at, 1)
      },
      refusalText: (error) => (error as Error).message
    }),
    shown: () => view,
    timers: () => timers.length,
    writes,
    tick: (ms: number) => {
      now += ms
      for (const t of timers.filter((t) => t.at <= now)) {
        timers.splice(timers.indexOf(t), 1)
        t.run()
      }
    }
  }
}

/** The main process's answer: a list without Work is refused while Work's pane is open. */
async function answerAsMain(write: Write, workPaneOpen: boolean): Promise<void> {
  if (workPaneOpen && !write.roster.some((row) => row.id === 'p1')) await write.refuse()
  else await write.ack()
}

describe('the account roster saves', () => {
  it('shows "saved" only once the main process acknowledges, and clears it after its time', async () => {
    const h = harness()
    h.saves.rename('p1', 'Work 2')
    expect(h.shown()).toEqual({ roster: [{ ...work, label: 'Work 2' }, home], message: null })
    await h.writes[0].ack()
    expect(h.shown().message).toBe(ROSTER_SAVED_MESSAGE)
    h.tick(ROSTER_SAVED_MS)
    expect(h.shown().message).toBeNull()
  })

  it('a refused write puts the acknowledged roster back at once, from memory, and its sentence stays', async () => {
    const h = harness()
    h.saves.remove('p1')
    expect(h.shown().roster).toEqual([home])
    await h.writes[0].refuse()
    expect(h.shown()).toEqual({ roster: [work, home], message: refusal })
    h.tick(10 * ROSTER_SAVED_MS)
    expect(h.shown().message).toBe(refusal)
    // The next save replaces the sentence, and its acknowledgement says "saved".
    h.saves.rename('p2', 'Home 2')
    expect(h.shown().message).toBeNull()
    await h.writes[1].ack()
    expect(h.shown()).toEqual({ roster: [work, { ...home, label: 'Home 2' }], message: ROSTER_SAVED_MESSAGE })
  })

  it('an older save cannot wipe a refusal: the blur before a remove click', async () => {
    const h = harness()
    h.saves.rename('p1', 'Work') // the name field loses focus
    h.saves.remove('p1') // then the remove button
    await h.writes[0].ack()
    expect(h.shown().message).toBeNull() // the older acknowledgement shows nothing
    expect(h.writes).toHaveLength(2)
    await h.writes[1].refuse()
    h.tick(10 * ROSTER_SAVED_MS)
    expect(h.shown()).toEqual({ roster: [work, home], message: refusal })
  })

  it('a later edit cannot send a refused removal again', async () => {
    const h = harness()
    h.saves.remove('p1')
    await h.writes[0].refuse()
    // The pane closes; he renames Home and leaves the field.
    h.saves.rename('p2', 'Home 2')
    expect(h.writes[1].roster).toEqual([work, { ...home, label: 'Home 2' }])
  })

  it.each([
    ['closes between the two writes', false],
    ['stays open', true]
  ] as const)(
    'a role change asked for before a removal is refused never carries the removal: the pane %s',
    async (_case, openAtSecondWrite) => {
      const h = harness()
      h.saves.remove('p1') // Work's pane is open
      h.saves.change('p2', { role: 'both' }) // asked for before the refusal arrives
      expect(h.writes).toHaveLength(1)
      await answerAsMain(h.writes[0], true)
      expect(h.writes).toHaveLength(2)
      // Built on the acknowledged roster without the refused removal: Work is in it, so nothing is purged.
      expect(h.writes[1].roster).toEqual([work, { ...home, role: 'both' }])
      await answerAsMain(h.writes[1], openAtSecondWrite)
      expect(h.writes).toHaveLength(2)
      // The role change is saved, and the refusal's sentence is not replaced by it.
      expect(h.shown()).toEqual({ roster: [work, { ...home, role: 'both' }], message: refusal })
      h.tick(10 * ROSTER_SAVED_MS)
      expect(h.shown().message).toBe(refusal)
    }
  )

  it('a refusal in the middle of three queued operations drops that one alone', async () => {
    const h = harness()
    const extra: Row = { id: 'p3', label: 'Claude 3', role: 'orchestrator' }
    h.saves.rename('p2', 'Home 2') // in flight
    h.saves.add(extra)
    h.saves.remove('p1') // refused below
    h.saves.change('p2', { role: 'both' })
    expect(h.shown().roster).toEqual([{ ...home, label: 'Home 2', role: 'both' }, extra])
    await h.writes[0].ack()
    await h.writes[1].ack()
    expect(h.writes[2].roster).toEqual([{ ...home, label: 'Home 2' }, extra])
    await h.writes[2].refuse()
    // Work is back at once, the queued role change still shows, and the next write is built without the removal.
    expect(h.shown()).toEqual({ roster: [work, { ...home, label: 'Home 2', role: 'both' }, extra], message: refusal })
    expect(h.writes[3].roster).toEqual([work, { ...home, label: 'Home 2', role: 'both' }, extra])
    await h.writes[3].ack()
    expect(h.writes).toHaveLength(4)
    expect(h.shown()).toEqual({ roster: [work, { ...home, label: 'Home 2', role: 'both' }, extra], message: refusal })
  })

  it('writes one at a time, in order: the second waits until the first is answered', async () => {
    const h = harness()
    h.saves.rename('p1', 'A')
    h.saves.rename('p1', 'B')
    expect(h.writes).toHaveLength(1)
    await h.writes[0].ack()
    expect(h.writes).toHaveLength(2)
    expect(h.writes[1].roster[0].label).toBe('B')
    await h.writes[1].ack()
    expect(h.shown()).toEqual({ roster: [{ ...work, label: 'B' }, home], message: ROSTER_SAVED_MESSAGE })
  })

  it('says "saved" only when nothing is in flight or queued, even when the queued write changes nothing shown', async () => {
    const h = harness()
    h.saves.rename('p1', 'Desk')
    h.saves.rename('p1', 'Desk') // he leaves the field again
    await h.writes[0].ack()
    expect(h.shown().message).toBeNull()
    await h.writes[1].ack()
    expect(h.shown().message).toBe(ROSTER_SAVED_MESSAGE)
  })

  it('a removal drops the typing in its row: a refused removal shows the acknowledged name', async () => {
    const h = harness()
    h.saves.type('p1', 'half typed')
    h.saves.remove('p1')
    await h.writes[0].refuse()
    expect(h.shown()).toEqual({ roster: [work, home], message: refusal })
  })

  it('an account added under an id already there is not added twice', async () => {
    const h = harness()
    h.saves.add({ ...work, label: 'Again' })
    expect(h.writes[0].roster).toEqual([work, home])
  })

  it('a slow reply never replaces what was typed or asked for after it', async () => {
    const h = harness()
    h.saves.remove('p1')
    // While the write is unanswered he types in the other row.
    h.saves.type('p2', 'Home typed')
    await h.writes[0].refuse()
    // Work comes back, and the typing stays.
    expect(h.shown().roster).toEqual([work, { ...home, label: 'Home typed' }])
    expect(h.shown().message).toBe(refusal)
    // An operation asked for while the refused one was in flight is still written, and shown.
    const g = harness()
    g.saves.remove('p1')
    g.saves.rename('p2', 'New')
    await g.writes[0].refuse()
    expect(g.shown()).toEqual({ roster: [work, { ...home, label: 'New' }], message: refusal })
    await g.writes[1].ack()
    expect(g.shown()).toEqual({ roster: [work, { ...home, label: 'New' }], message: refusal })
  })

  it('recovers from memory: a refusal shows the acknowledged roster, its own renames included', async () => {
    const h = harness()
    h.saves.rename('p1', 'Work 2')
    await h.writes[0].ack()
    h.saves.remove('p1')
    await h.writes[1].refuse()
    expect(h.shown().roster).toEqual([{ ...work, label: 'Work 2' }, home])
  })

  it('shows nothing after the editor is closed', async () => {
    const h = harness()
    h.saves.remove('p1')
    const before = h.shown()
    h.saves.close()
    await h.writes[0].refuse()
    h.saves.type('p1', 'late')
    h.saves.say('late')
    expect(h.shown()).toBe(before)
    // An acknowledgement after close starts no timer either.
    const g = harness()
    g.saves.rename('p1', 'Work 2')
    g.saves.close()
    await g.writes[0].ack()
    expect(g.timers()).toBe(0)
  })

  it.each([
    ['acknowledged', 'ack', [{ ...work, label: 'Desk' }]],
    ['refused', 'refuse', [work]]
  ] as const)(
    'closing with a write in flight and one queued still writes both, in order (the first %s)',
    async (_case, answer, second) => {
      const h = harness()
      h.saves.rename('p1', 'Desk')
      h.saves.remove('p2')
      const before = h.shown()
      h.saves.close()
      await h.writes[0][answer]()
      // The queued removal is still sent, built on what was acknowledged.
      expect(h.writes).toHaveLength(2)
      expect(h.writes[1].roster).toEqual(second)
      await h.writes[1].ack()
      expect(h.writes).toHaveLength(2)
      expect(h.shown()).toBe(before)
      expect(h.timers()).toBe(0)
    }
  )

  it('a refused rename shows the acknowledged name again', async () => {
    const h = harness()
    h.saves.rename('p1', 'Refused')
    await h.writes[0].refuse()
    expect(h.shown().roster).toEqual([work, home])
  })

  it.each([
    ['rename', { label: 'Work typo' }],
    ['role change', { role: 'both' }]
  ] as const)(
    'a refused %s goes back to the acknowledged value even when another row was typed in meanwhile',
    async (_case, patch) => {
      const h = harness()
      h.saves.change('p1', patch)
      h.saves.type('p2', 'Home 2') // typing in the other row before the refusal arrives
      await h.writes[0].refuse()
      expect(h.shown()).toEqual({ roster: [work, { ...home, label: 'Home 2' }], message: refusal })
      // Leaving that field writes the typing alone.
      h.saves.rename('p2', 'Home 2')
      expect(h.writes[1].roster).toEqual([work, { ...home, label: 'Home 2' }])
    }
  )

  it('any other message replaces the one shown, cancels the timer, and stays', async () => {
    const h = harness()
    h.saves.rename('p1', 'Work')
    await h.writes[0].ack()
    h.saves.say('login pane opened')
    h.tick(10 * ROSTER_SAVED_MS)
    expect(h.shown().message).toBe('login pane opened')
  })

  it('shows "saved" only when what is shown is the acknowledged roster', async () => {
    const h = harness()
    h.saves.rename('p1', 'Desk')
    h.saves.type('p2', 'Ho') // not saved yet when the acknowledgement arrives
    await h.writes[0].ack()
    expect(h.shown()).toEqual({
      roster: [
        { ...work, label: 'Desk' },
        { ...home, label: 'Ho' }
      ],
      message: null
    })
    h.saves.rename('p2', 'Ho')
    await h.writes[1].ack()
    expect(h.shown().message).toBe(ROSTER_SAVED_MESSAGE)
  })

  it('a name left blank gets its acknowledged name back and saves nothing', async () => {
    const h = harness()
    for (const blank of ['', '   ']) {
      h.saves.type('p1', blank)
      h.saves.rename('p1', blank) // he leaves the field
      expect(h.shown().roster).toEqual([work, home])
    }
    expect(h.writes).toHaveLength(0)
  })

  it('a blank name next to a real change keeps the name and saves the change', async () => {
    const h = harness()
    h.saves.rename('p1', '')
    h.saves.rename('p2', 'Home 2')
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0].roster).toEqual([work, { ...home, label: 'Home 2' }])
  })

  it.each([
    ['acknowledged', 'ack', [{ ...work, label: 'Desk' }, home], ROSTER_SAVED_MESSAGE],
    ['refused', 'refuse', [work, home], refusal]
  ] as const)(
    'blanking a name while its rename is in flight shows the in-flight name and writes nothing (the rename %s)',
    async (_case, answer, roster, message) => {
      const h = harness()
      h.saves.rename('p1', 'Desk')
      h.saves.type('p1', '')
      h.saves.rename('p1', '')
      expect(h.shown().roster).toEqual([{ ...work, label: 'Desk' }, home])
      expect(h.writes).toHaveLength(1)
      await h.writes[0][answer]()
      // What is shown is what was acknowledged, and "saved" is said only of that.
      expect(h.shown()).toEqual({ roster, message })
      expect(h.writes).toHaveLength(1)
    }
  )

  it('blanking a name while its add is in flight never writes a blank name', async () => {
    const h = harness()
    const extra: Row = { id: 'p3', label: 'Claude 3', role: 'orchestrator' }
    h.saves.add(extra)
    h.saves.type('p3', '')
    h.saves.rename('p3', ' ')
    expect(h.shown().roster).toEqual([work, home, extra])
    await h.writes[0].ack()
    expect(h.writes.map((w) => w.roster)).toEqual([[work, home, extra]])
    expect(h.shown()).toEqual({ roster: [work, home, extra], message: ROSTER_SAVED_MESSAGE })
  })

  it('a blank name goes back to the newest name known: a queued rename before the one in flight', async () => {
    const h = harness()
    h.saves.rename('p2', 'Home 2') // in flight
    h.saves.rename('p1', 'Desk') // queued
    h.saves.rename('p1', '')
    expect(h.shown().roster).toEqual([
      { ...work, label: 'Desk' },
      { ...home, label: 'Home 2' }
    ])
    await h.writes[0].ack()
    await h.writes[1].ack()
    expect(h.writes.map((w) => w.roster[0].label)).toEqual(['Work', 'Desk'])
    expect(h.shown()).toEqual({
      roster: [
        { ...work, label: 'Desk' },
        { ...home, label: 'Home 2' }
      ],
      message: ROSTER_SAVED_MESSAGE
    })
  })

  it('never writes a blank name, whatever is asked for', async () => {
    const h = harness()
    h.saves.add({ id: 'p3', label: '  ', role: 'orchestrator' })
    h.saves.change('p1', { label: '', role: 'both' })
    expect(h.writes.map((w) => w.roster)).toEqual([[{ ...work, role: 'both' }, home]])
  })

  it('a write that throws at once counts as refused', async () => {
    const saves = new RosterSaves<Row>([work], {
      write: () => {
        throw new Error('no bridge')
      },
      show: (v) => (shown = v),
      setTimer: () => 0,
      clearTimer: () => {},
      refusalText: (e) => (e as Error).message
    })
    let shown: RosterView<Row> = saves.view()
    saves.remove('p1')
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(shown).toEqual({ roster: [work], message: 'no bridge' })
  })
})
