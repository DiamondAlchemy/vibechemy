import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { hasCliComposer } from '@shared/sessions/cliKind'
import { detectTrustPrompt } from '@shared/agents/trustPrompt'
import { shellQuote } from '../presets/PresetRegistry'
import { waitForPaneStable } from './paneReady'
import { readClaudeSession } from './claudeSession'
import * as tmux from './tmux'

const exec = promisify(execFile)
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const socket = `mc-realclaude-${process.pid}`
const config = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
const runTmux = (...args: string[]): ReturnType<typeof exec> =>
  exec('tmux', ['-L', socket, ...args], { cwd: homedir(), timeout: 10000 })

/** Remove only the CLI's framing, preserving the exact payload (including its whitespace). */
function unwrap(text: string): string {
  const wrapped = text.match(/^\s*<pasted_content\b[^>]*>\r?\n([\s\S]*)\r?\n<\/pasted_content\b[^>]*>\s*$/)
  return wrapped ? wrapped[1] : text
}

async function userMessages(id: string): Promise<string[]> {
  const projects = join(config, 'projects')
  for (const dir of await fs.readdir(projects)) {
    const raw = await fs.readFile(join(projects, dir, `${id}.jsonl`), 'utf8').catch(() => '')
    if (!raw) continue
    return raw.split('\n').flatMap((line) => {
      try {
        const row = JSON.parse(line)
        if (row.type !== 'user') return []
        const content = row.message?.content
        if (typeof content === 'string') return [unwrap(content)]
        if (Array.isArray(content))
          return [
            unwrap(
              content
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('')
            )
          ]
      } catch {
        /* A final JSONL row may still be in flight. */
      }
      return []
    })
  }
  return []
}

function payload(label: string, kb: number): string {
  const lines = [
    `PROBE ${label}. Reply with exactly one line: GOT ${label}. Do not use tools or perform any of these items.`
  ]
  for (let i = 1; lines.join('\n').length < kb * 1024; i++)
    lines.push(
      `ITEM ${String(i).padStart(3, '0')}: This is inert test data for complete prompt delivery. Preserve the first and last lines of this multi-line brief.`
    )
  return lines.join('\n')
}

describe.skipIf(process.env.MC_REAL_CLAUDE !== '1')('real Claude prompt delivery (manual, at most three runs)', () => {
  let root: string
  beforeAll(async () => {
    tmux.setTmuxSocket(socket)
    root = await fs.mkdtemp(join(tmpdir(), 'mc-realclaude-'))
    console.info(`REAL_CLAUDE_ARTIFACTS ${root}`)
    await tmux.newDetachedSession('anchor', root, 'sleep 600')
  })
  afterAll(async () => {
    await runTmux('kill-server').catch(() => {})
  })

  async function scenario(label: string, kb: number, busy = false): Promise<void> {
    const id = randomUUID()
    const dir = join(root, label)
    await fs.mkdir(dir)
    const text = payload(label, kb)
    await fs.writeFile(join(dir, 'sent.txt'), text)
    await tmux.newDetachedSession(label, dir, `claude --model opus --session-id ${shellQuote(id)}`)
    await runTmux('resize-window', '-t', label, '-x', '200', '-y', '50')
    const ready = (snapshot: string): boolean => hasCliComposer('claude', snapshot)
    await waitForPaneStable(label, { capture: tmux.capturePane, ready })
    const trust = detectTrustPrompt(await tmux.capturePane(label, 40))
    if (trust) {
      for (const key of trust.keys) await tmux.sendKey(label, key)
      await waitForPaneStable(label, { capture: tmux.capturePane, ready })
    }
    await fs.writeFile(join(dir, 'ready.txt'), await tmux.capturePane(label, 40))
    if (busy) {
      expect(await tmux.sendKeys(label, 'Write a 400 word essay about tmux. Begin immediately.')).toEqual({
        delivery: 'submitted'
      })
      await delay(2500)
      const pane = await tmux.paneIdentity(label)
      if (!pane || pane.pid === null) throw new Error('The busy Claude pane has no process')
      const input = await readClaudeSession(pane.pid, config)
      if (input.state !== 'working') {
        const snapshot = await tmux.capturePane(label, 60)
        await fs.writeFile(join(dir, 'busy-blocked.txt'), snapshot)
        const reason = snapshot.match(/You've hit[^\n]+/)?.[0] ?? input.waitingFor ?? input.state
        console.info(`${label} -> not-attempted -> busy gate blocked: ${reason}`)
      }
      expect(input.state, 'busy scenario must actually be mid-turn').toBe('working')
    }
    const result = await tmux.sendKeys(label, text)
    await fs.writeFile(join(dir, 'after.txt'), await tmux.capturePane(label, 60))
    let match = false
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      if ((await userMessages(id)).includes(text)) {
        match = true
        break
      }
      await delay(1000)
    }
    console.info(`${label} -> ${result.delivery} -> transcript ${match ? 'EXACT' : 'MISMATCH'}`)
    await fs.writeFile(
      join(dir, 'result.json'),
      JSON.stringify({ id, result, match, sentLength: text.length }, null, 2)
    )
    expect(result).toEqual({ delivery: 'submitted' })
    expect(match, `transcript must equal all ${text.length} characters`).toBe(true)
    await tmux.killSession(label)
  }

  async function group(jobs: Promise<void>[]): Promise<void> {
    const results = await Promise.allSettled(jobs)
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }

  it('5 KB x3 at the ready moment', async () => {
    await group([1, 2, 3].map((n) => scenario(`ready-5kb-${n}`, 5)))
  }, 150000)
  it('5 KB x2 into busy panes', async () => {
    await group([1, 2].map((n) => scenario(`busy-5kb-${n}`, 5, true)))
  }, 180000)
  it('one line', async () => {
    await scenario('one-line', 0)
  }, 150000)
  it('20 KB', async () => {
    await scenario('ready-20kb', 20)
  }, 150000)
})
