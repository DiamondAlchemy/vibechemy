/**
 * Differential test pinning `deliverText` (`src/shared/terminal/deliverText.ts`)
 * against `tmux.sendKeys` (`src/main/sessions/tmux.ts:328-387`) on real tmux panes
 * running identical Node fixture programs on the test suite's private socket.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderPosixProgram } from '@shared/launch/posix'
import { deliverText } from '@shared/terminal/deliverText'
import type { TransportSendResult } from '@shared/terminal/sendDelivery'
import * as tmux from './tmux'

const FIXTURE_SOURCE = `
const mode = process.argv[2]
let buf = ''
let enters = 0
if (process.stdin.isTTY) process.stdin.setRawMode(true)
process.stdin.resume()

function render(text) {
  process.stdout.write('\\x1b[H\\x1b[2J❯ ' + text + '\\r\\n────────────────\\r\\n')
}

if (mode === 'plain') {
  process.stdout.write('PLAIN_READY\\r\\n')
} else {
  render('')
}

process.stdin.on('data', (chunk) => {
  const s = chunk.toString('utf8')
  if (mode === 'die-on-paste') {
    // Let paste-buffer return cleanly before dying mid-settle (avoids a load-dependent race on paste-buffer).
    setTimeout(() => process.exit(0), 50)
    return
  }
  if (mode === 'plain') {
    process.stdout.write('GOT:' + s.replace(/\\r/g, '<CR>') + '\\r\\n')
    return
  }
  for (const ch of s) {
    if (ch === '\\r') {
      enters++
      if (mode === 'die-on-enter') {
        process.exit(0)
      }
      if (mode === 'composer') {
        const submitted = buf
        buf = ''
        process.stdout.write('\\x1b[H\\x1b[2JSubmitted: ' + submitted + '\\r\\n❯ \\r\\n────────────────\\r\\n')
      } else if (mode === 'ignore-first-enter') {
        if (enters >= 2) {
          const submitted = buf
          buf = ''
          process.stdout.write('\\x1b[H\\x1b[2JSubmitted: ' + submitted + '\\r\\n❯ \\r\\n────────────────\\r\\n')
        }
      }
      // mode === 'swallow-enter': keep buf staged in composer
    } else if (mode !== 'drop-paste') {
      buf += ch
    }
  }
  if (mode !== 'drop-paste' && !(mode === 'composer' && enters > 0) && !(mode === 'ignore-first-enter' && enters >= 2)) {
    render(buf)
  }
})
setInterval(() => {}, 1 << 30)
`

async function waitForScreen(name: string, needle: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    const cap = await tmux.capturePane(name, 20).catch(() => '')
    if (cap.includes(needle)) return
    await new Promise((r) => setTimeout(r, 30))
  }
  throw new Error(`Timed out waiting for "${needle}" on ${name}`)
}

if (process.platform === 'win32') {
  describe.skip('deliverText differential against real tmux.sendKeys', () => {
    it('needs tmux, which Windows does not have', () => {})
  })
} else {
  if (!/^vibechemy-test-/.test(tmux.tmuxSocket())) {
    throw new Error(`Refusing to run on tmux socket ${tmux.tmuxSocket()}`)
  }

  describe('deliverText differential against real tmux.sendKeys', { timeout: 30000 }, () => {
    let dir: string
    let fixturePath: string
    const created: string[] = []
    let seq = 0

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'mc-deliver-diff-'))
      fixturePath = join(dir, 'fixture.mjs')
      writeFileSync(fixturePath, FIXTURE_SOURCE, 'utf8')
    })

    afterEach(async () => {
      for (const name of created.splice(0)) {
        if (await tmux.hasSession(name)) await tmux.killSession(name).catch(() => {})
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
    })

    async function spawnFixture(mode: string): Promise<string> {
      const name = `diff_${process.pid}_${seq++}`
      created.push(name)
      const cmd = renderPosixProgram({
        file: process.execPath,
        args: [fixturePath, mode],
        env: {},
        unsetEnv: []
      })
      await tmux.newDetachedSession(name, dir, cmd, false)
      await waitForScreen(name, mode === 'plain' ? 'PLAIN_READY' : '❯')
      return name
    }

    function deliverOverRealTmux(name: string, text: string): Promise<TransportSendResult> {
      return deliverText(text, {
        paste: (t) => tmux.pasteText(name, t),
        capture: (lines) => tmux.capturePane(name, lines),
        key: (k) => tmux.sendKey(name, k),
        isLive: () => tmux.isPaneLive(name),
        leaveScrollMode: () => tmux.cancelCopyMode(name)
      })
    }

    const cases: Array<{
      name: string
      mode: string
      text: string
      expectedDelivery: TransportSendResult['delivery']
    }> = [
      {
        name: 'composer stages text and clears on Enter -> submitted',
        mode: 'composer',
        text: 'build the adapter',
        expectedDelivery: 'submitted'
      },
      {
        name: 'composer ignores first Enter and clears on retry -> submitted',
        mode: 'ignore-first-enter',
        text: 'retry submit task',
        expectedDelivery: 'submitted'
      },
      {
        name: 'composer never clears on Enter -> staged',
        mode: 'swallow-enter',
        text: 'stays in composer',
        expectedDelivery: 'staged'
      },
      {
        name: 'composer drops pasted text -> not-staged',
        mode: 'drop-paste',
        text: 'never appears',
        expectedDelivery: 'not-staged'
      },
      {
        name: 'program with no composer marker -> enter-sent',
        mode: 'plain',
        text: 'plain input line',
        expectedDelivery: 'enter-sent'
      },
      {
        name: 'empty text to composer -> enter-sent',
        mode: 'composer',
        text: '',
        expectedDelivery: 'enter-sent'
      },
      {
        name: 'pane dies upon Enter mid-delivery -> pane-gone',
        mode: 'die-on-enter',
        text: 'dies on enter',
        expectedDelivery: 'pane-gone'
      },
      {
        name: 'pane dies upon paste mid-delivery -> pane-gone',
        mode: 'die-on-paste',
        text: 'dies on paste',
        expectedDelivery: 'pane-gone'
      }
    ]

    for (const tc of cases) {
      it(`matches tmux.sendKeys: ${tc.name}`, async () => {
        const [paneA, paneB] = await Promise.all([spawnFixture(tc.mode), spawnFixture(tc.mode)])
        const [fromTmux, fromDeliver] = await Promise.all([
          tmux.sendKeys(paneA, tc.text),
          deliverOverRealTmux(paneB, tc.text)
        ])
        expect(fromTmux.delivery).toBe(tc.expectedDelivery)
        expect(fromDeliver).toEqual(fromTmux)
      })
    }
  })
}
