import { describe, it, expect, afterEach } from 'vitest'
import {
  hasTmux,
  isPaneLive,
  paneIdentity,
  newDetachedSession,
  hasSession,
  listSessions,
  killSession,
  sendKeys,
  sendKeysNoEnter,
  capturePane,
  configureServer,
  tmuxSocket,
  setTmuxSocket
} from './tmux'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { tmpdir } from 'node:os'
import { resolveClipboardCommand } from './tmuxClipboard'

const pexec = promisify(execFile)
const NAME = 'mc_test_' + process.pid
setTmuxSocket(`vibechemy-test-tmux-${process.pid}`)

// A keeper holds the server up beside NAME. It is killed last, after NAME is checked: its kill takes
// the server down, and a query sent while the server goes can fail ("server exited unexpectedly").
const keepers: string[] = []

afterEach(async () => {
  try {
    if (await hasSession(NAME)) await killSession(NAME)
  } finally {
    for (const keeper of keepers.splice(0)) await killSession(keeper)
  }
})

// Needs a scratch tmux server.
describe.skipIf(process.platform === 'win32')('tmux helpers (integration)', () => {
  it('detects tmux is installed', async () => {
    expect(await hasTmux()).toBe(true)
  })

  it('creates, lists, detects and kills a detached session', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    expect(await hasSession(NAME)).toBe(true)
    expect(await listSessions()).toContain(NAME)
    await killSession(NAME)
    expect(await hasSession(NAME)).toBe(false)
  })

  it('runs on a dedicated socket, isolated from another private tmux server', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    const otherSocket = `${tmuxSocket()}-other`
    await pexec('tmux', ['-L', otherSocket, 'new-session', '-d', '-s', 'anchor', 'sleep 120'])
    try {
      await expect(pexec('tmux', ['-L', otherSocket, 'has-session', '-t', NAME])).rejects.toThrow()
    } finally {
      await pexec('tmux', ['-L', otherSocket, 'kill-server'])
    }
  })

  it('sends literal input to a pane (task injection)', async () => {
    await newDetachedSession(NAME, tmpdir(), 'cat') // cat echoes each submitted line back into the pane
    expect(await sendKeys(NAME, 'MARKER123')).toEqual({ delivery: 'enter-sent' })
    await new Promise((r) => setTimeout(r, 400))
    const { stdout } = await pexec('tmux', ['-L', tmuxSocket(), 'capture-pane', '-t', NAME, '-p'])
    expect(stdout).toContain('MARKER123')
    await killSession(NAME)
  })

  it('reports pane-gone when the target disappears between staging and Enter', async () => {
    // The server's own hook ends the session right after the paste lands, before any later command;
    // a sleep in the test can land before the paste under load. The keeper holds the server up, so
    // the case is about the target going, not about the server shutting down. The keeper's name must
    // not start with NAME: tmux resolves a missing target by prefix.
    const keeper = `keeper_${process.pid}`
    await newDetachedSession(keeper, tmpdir(), 'sleep 120')
    keepers.push(keeper)
    await newDetachedSession(NAME, tmpdir(), 'cat')
    await pexec('tmux', ['-L', tmuxSocket(), 'set-hook', '-t', NAME, 'after-paste-buffer', `kill-session -t ${NAME}`])
    expect(await sendKeys(NAME, 'STAGED_BEFORE_EXIT')).toEqual({ delivery: 'pane-gone' })
    expect(await hasSession(NAME)).toBe(false)
  })

  it('reports pane-gone when tmux retained a dead target that cannot consume Enter', async () => {
    await newDetachedSession(NAME, tmpdir(), 'cat')
    await pexec('tmux', ['-L', tmuxSocket(), 'set-option', '-t', NAME, 'remain-on-exit', 'on'])
    await pexec('tmux', ['-L', tmuxSocket(), 'send-keys', '-t', NAME, 'C-d'])

    let paneDead = '0'
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const { stdout } = await pexec('tmux', ['-L', tmuxSocket(), 'display-message', '-p', '-t', NAME, '#{pane_dead}'])
      paneDead = stdout.trim()
      if (paneDead === '1') break
      await new Promise((r) => setTimeout(r, 20))
    }

    expect(paneDead).toBe('1')
    expect(await sendKeys(NAME, '')).toEqual({ delivery: 'pane-gone' })
  })

  it('reports send-failed when tmux rejects the text send command', async () => {
    expect(await sendKeys(`${NAME}_missing`, 'NOT_SENT')).toMatchObject({ delivery: 'send-failed' })
  })

  it('captures a pane’s recent output', async () => {
    await newDetachedSession(NAME, tmpdir(), 'cat')
    await sendKeys(NAME, 'CAPTURE_ME_42')
    await new Promise((r) => setTimeout(r, 400))
    const out = await capturePane(NAME)
    expect(out).toContain('CAPTURE_ME_42')
    await killSession(NAME)
  })

  it('configures the server on every spawn: mouse ON (natural scroll v2), history 50k, wheel bindings, set-clipboard on', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    // Forward the wheel to the application or copy mode. TerminalPane handles unmodified focus
    // clicks so one click still allows typing.
    const { stdout: mouse } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-g', 'mouse'])
    expect(mouse.trim()).toBe('mouse on')
    const { stdout: status } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-g', 'status'])
    expect(status.trim()).toBe('status off')
    const { stdout: hist } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-g', 'history-limit'])
    expect(hist.trim()).toBe('history-limit 50000')
    // window-size smallest: a second, larger client must never clip a pane's text.
    const { stdout: winSize } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-gw', 'window-size'])
    expect(winSize.trim()).toBe('window-size smallest')
    const { stdout: binds } = await pexec('tmux', ['-L', tmuxSocket(), 'list-keys'])
    expect(binds).toContain('WheelUpPane')
    const clipboard = await resolveClipboardCommand()
    for (const table of ['copy-mode', 'copy-mode-vi']) {
      const binding = binds.split('\n').find((line) => new RegExp(`-T\\s+${table}\\s+MouseDragEnd1Pane\\s`).test(line))
      if (clipboard) expect(binding?.replace(/"/g, '')).toContain(`send-keys -X copy-pipe ${clipboard}`)
      else expect(binding).toBeUndefined()
    }
    // click-exits-copy-mode: a scrolled-back pane must not trap the next click
    expect(binds).toMatch(/copy-mode\s+MouseDown1Pane\s+send-keys -X cancel/)
    const { stdout: clip } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-g', 'set-clipboard'])
    expect(clip.trim()).toBe('set-clipboard on')
  })

  it('configureServer releases windows pinned by resize-window (a window-local manual size overrides smallest)', async () => {
    await newDetachedSession(NAME, tmpdir(), 'sleep 120')
    await pexec('tmux', ['-L', tmuxSocket(), 'resize-window', '-t', NAME, '-x', '170', '-y', '50'])
    const pinned = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-w', '-t', NAME, 'window-size'])
    expect(pinned.stdout.trim()).toBe('window-size manual')
    await configureServer()
    const { stdout } = await pexec('tmux', ['-L', tmuxSocket(), 'show-options', '-w', '-t', NAME, 'window-size'])
    expect(stdout.trim()).toBe('')
  })
})

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('sendKeysNoEnter types WITHOUT submitting (insert-only cross-workspace dispatch)', async () => {
  await newDetachedSession(NAME, tmpdir(), 'cat') // cat echoes each SUBMITTED line back
  await sendKeysNoEnter(NAME, 'STAGED_ONLY_99')
  await new Promise((r) => setTimeout(r, 400))
  const before = await capturePane(NAME)
  // typed on the input line (tty echo) but NOT submitted — cat has not echoed a second copy
  expect(before.match(/STAGED_ONLY_99/g)?.length).toBe(1)
  await sendKeys(NAME, '') // the lone-Enter rescue submits it
  await new Promise((r) => setTimeout(r, 400))
  const after = await capturePane(NAME)
  expect(after.match(/STAGED_ONLY_99/g)?.length).toBe(2)
  await killSession(NAME)
})

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('dash-leading operator text is sent literally, not parsed as flags', async () => {
  await newDetachedSession(NAME, tmpdir(), 'cat')
  await sendKeys(NAME, '--force -v hello')
  await new Promise((r) => setTimeout(r, 400))
  const out = await capturePane(NAME)
  expect(out).toContain('--force -v hello')
  await killSession(NAME)
})

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('insert-only delivery exits real tmux copy-mode before pasting', async () => {
  await newDetachedSession(NAME, tmpdir(), 'cat')
  await pexec('tmux', ['-L', tmuxSocket(), 'copy-mode', '-t', NAME])
  const mode = async (): Promise<string> =>
    (await pexec('tmux', ['-L', tmuxSocket(), 'display-message', '-p', '-t', NAME, '#{pane_in_mode}'])).stdout.trim()
  expect(await mode()).toBe('1')
  await sendKeysNoEnter(NAME, 'COPY_MODE_RESCUED')
  expect(await mode()).toBe('0')
  expect(await capturePane(NAME)).toContain('COPY_MODE_RESCUED')
})

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('runs a zsh command while retaining the transport-only delivery result', async () => {
  await newDetachedSession(NAME, tmpdir(), '/bin/zsh -f')
  expect(await sendKeys(NAME, 'echo hi')).toEqual({ delivery: 'enter-sent' })
  await new Promise((resolve) => setTimeout(resolve, 100))
  expect((await capturePane(NAME)).split('\n').map((line) => line.trim())).toContain('hi')
})

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('confirms gone pane ids and sessions on tmux 3.6 even when display-message exits zero', async () => {
  await newDetachedSession(NAME, tmpdir(), 'sleep 120')
  const live = await paneIdentity(NAME)
  expect(await isPaneLive(live!.paneId)).toBe(true)
  for (const target of ['%999999', NAME + '_gone']) {
    expect(await isPaneLive(target)).toBe(false)
    expect(await paneIdentity(target)).toBeNull()
  }
  await killSession(NAME)
  expect(await isPaneLive(live!.paneId)).toBe(false)
  expect(await paneIdentity(live!.paneId)).toBeNull()
})
