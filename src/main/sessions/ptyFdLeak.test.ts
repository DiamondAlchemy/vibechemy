import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as pty from 'node-pty'

// node-pty 1.1.0 leaked one /dev/ptmx master, the parent-side slave and the exit-watcher
// kqueue per spawn on macOS; each leaked master pins a slot of the Mac-wide
// kern.tty.ptmx_max table until the process exits. This spawns and reaps real ptys and
// counts what this process still holds afterwards.
const CYCLES = 20
const SLACK = 1

interface Census {
  ptmx: number
  kqueue: number
  revoked: number
  ttys: number
}

function census(): Census {
  const out = execFileSync('/usr/sbin/lsof', ['-n', '-P', '-p', String(process.pid)], {
    encoding: 'utf8'
  })
  const lines = out.split('\n').slice(1)
  return {
    ptmx: lines.filter((l) => l.includes('/dev/ptmx')).length,
    kqueue: lines.filter((l) => /\bKQUEUE\b/.test(l)).length,
    revoked: lines.filter((l) => l.includes('(revoked)')).length,
    ttys: readdirSync('/dev').filter((n) => /^ttys\d+$/.test(n)).length
  }
}

async function cycle(): Promise<void> {
  const child = pty.spawn('/bin/sleep', ['30'], { cwd: '/tmp', env: process.env })
  const exited = new Promise<void>((resolve) => child.onExit(() => resolve()))
  child.kill()
  await exited
}

describe.skipIf(process.platform !== 'darwin')('node-pty descriptor retention', () => {
  it('spawn, kill and reap leaves no pty, kqueue or tty slot behind', async () => {
    await cycle() // warm lazy handles before the baseline
    const before = census()
    for (let i = 0; i < CYCLES; i++) await cycle()
    const after = census()
    const delta = {
      ptmx: after.ptmx - before.ptmx,
      kqueue: after.kqueue - before.kqueue,
      revoked: after.revoked - before.revoked,
      ttys: after.ttys - before.ttys
    }
    // ttys is Mac-wide (other panes open during the run), so it is logged, not asserted.
    console.log(JSON.stringify({ cycles: CYCLES, before, after, delta }))
    expect(delta.ptmx).toBeLessThanOrEqual(SLACK)
    expect(delta.kqueue).toBeLessThanOrEqual(SLACK)
    expect(delta.revoked).toBeLessThanOrEqual(SLACK)
  }, 10_000)
})
