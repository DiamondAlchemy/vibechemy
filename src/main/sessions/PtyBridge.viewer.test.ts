// Attach a real node-pty viewer to a scratch tmux server. A window-local manual width overrides the
// global smallest-client policy and clips a narrow viewer. A packaged app can also lack a UTF-8
// locale, which makes tmux draw non-ASCII glyphs as underscores. Verify that attaching clears the
// local override and requests UTF-8.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { PtyBridge } from './PtyBridge'
import { newDetachedSession, hasSession, killSession, setTmuxSocket, tmuxSocket } from './tmux'

const pexec = promisify(execFile)
const NAME = 'mc_viewer_test_' + process.pid
setTmuxSocket(`vibechemy-test-viewer-${process.pid}`)

const tm = async (...args: string[]): Promise<string> =>
  (await pexec('tmux', ['-L', tmuxSocket(), ...args], { timeout: 5000 })).stdout.trim()
const windowSize = (): Promise<string> => tm('display-message', '-p', '-t', NAME, '#{window_width}x#{window_height}')
const localWindowSize = (): Promise<string> => tm('show-options', '-w', '-t', NAME, 'window-size')

async function until(probe: () => Promise<boolean>, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await probe()) return
    await new Promise((r) => setTimeout(r, 50))
  }
}

// The packaged app's environment: no locale at all. Restored after the suite.
const LOCALE_KEYS = ['LANG', 'LC_ALL', 'LC_CTYPE'] as const
const savedLocale: Partial<Record<(typeof LOCALE_KEYS)[number], string>> = {}
beforeAll(() => {
  for (const k of LOCALE_KEYS) {
    savedLocale[k] = process.env[k]
    delete process.env[k]
  }
})
afterAll(async () => {
  for (const k of LOCALE_KEYS) if (savedLocale[k] !== undefined) process.env[k] = savedLocale[k]
  await pexec('tmux', ['-L', tmuxSocket(), 'kill-server']).catch(() => {})
})

let bridge: PtyBridge | undefined
afterEach(async () => {
  bridge?.disposeAll()
  bridge = undefined
  if (await hasSession(NAME)) await killSession(NAME)
})

// Needs a scratch tmux server.
describe.skipIf(process.platform === 'win32')('PtyBridge viewer attach (real tmux)', () => {
  it('reclaims a window an orchestrator pinned with resize-window, so the pane is never clipped', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    await tm('resize-window', '-t', NAME, '-x', '170', '-y', '50')
    expect(await localWindowSize()).toBe('window-size manual') // window-local sizing overrides the server default

    bridge = new PtyBridge(vi.fn(), vi.fn())
    expect(bridge.attach('s1', NAME, 100, 30)).toEqual({ ok: true })
    await until(async () => (await windowSize()) === '100x30')

    expect(await windowSize()).toBe('100x30')
    expect(await localWindowSize()).toBe('')
  })

  it('attaches as a UTF-8 client even with no locale in the environment', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    bridge = new PtyBridge(vi.fn(), vi.fn())
    expect(bridge.attach('s1', NAME, 100, 30)).toEqual({ ok: true })
    await until(async () => (await tm('list-clients', '-t', NAME, '-F', '#{client_utf8}')) !== '')

    expect(await tm('list-clients', '-t', NAME, '-F', '#{client_utf8}')).toBe('1')
  })
})
