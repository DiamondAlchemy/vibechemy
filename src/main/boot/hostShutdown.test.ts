import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { buildAppMenuTemplate } from './appMenu'
import {
  confirmQuitAndCloseAllPanesDialog,
  DEFAULT_CLOSE_GRACE_MS,
  hostAlreadyStoppedDialog,
  quitAndCloseAllPanes,
  shutdownFailureDialog,
  type ConfirmDialog,
  type HostControl,
  type HostProcessState,
  type InfoDialog
} from './hostShutdown'

function findFileQuitItem(template: MenuItemConstructorOptions[]): MenuItemConstructorOptions | undefined {
  const fileMenu = template.find((item) => item.label === 'File')
  if (!fileMenu || !Array.isArray(fileMenu.submenu)) return undefined
  return fileMenu.submenu.find((item) => item.label === 'Quit and Close All Panes...')
}

describe('buildAppMenuTemplate', () => {
  it('omits File > Quit and Close All Panes... on the tmux backend for macOS and Linux', () => {
    const mac = buildAppMenuTemplate({ platform: 'darwin', backendKind: 'tmux' })
    expect(mac.map((m) => m.role ?? m.label)).toEqual(['appMenu', 'editMenu', 'View', 'windowMenu'])
    expect(findFileQuitItem(mac)).toBeUndefined()

    const linux = buildAppMenuTemplate({ platform: 'linux', backendKind: 'tmux' })
    expect(linux.map((m) => m.role ?? m.label)).toEqual(['editMenu', 'View', 'windowMenu'])
    expect(findFileQuitItem(linux)).toBeUndefined()
  })

  it('adds File > Quit and Close All Panes... on the host backend for Windows and macOS dev', () => {
    const onClick = vi.fn()
    const win = buildAppMenuTemplate({ platform: 'win32', backendKind: 'host', onQuitAndCloseAllPanes: onClick })
    expect(win.map((m) => m.role ?? m.label)).toEqual(['File', 'editMenu', 'View', 'windowMenu'])
    const winItem = findFileQuitItem(win)
    expect(winItem).toBeDefined()
    winItem!.click?.({} as never, undefined, {} as never)
    expect(onClick).toHaveBeenCalledTimes(1)

    const macHost = buildAppMenuTemplate({ platform: 'darwin', backendKind: 'host', onQuitAndCloseAllPanes: onClick })
    expect(macHost.map((m) => m.role ?? m.label)).toEqual(['appMenu', 'File', 'editMenu', 'View', 'windowMenu'])
    expect(findFileQuitItem(macHost)).toBeDefined()
  })
})

describe('confirmQuitAndCloseAllPanesDialog', () => {
  it('states the exact census count for 0, 1, and multiple panes and promises nothing about the next start', () => {
    const zero = confirmQuitAndCloseAllPanesDialog(0)
    expect(zero.detail).toBe('No panes are running. Vibechemy will stop its background session host and quit.')
    expect(zero.buttons).toEqual(['Quit and Stop Host', 'Cancel'])
    expect(zero.defaultId).toBe(1)
    expect(zero.cancelId).toBe(1)

    const one = confirmQuitAndCloseAllPanesDialog(1)
    expect(one.detail).toBe(
      '1 pane is running and will be closed. Vibechemy will stop its background session host and quit.'
    )
    expect(one.buttons).toEqual(['Quit and Close All Panes', 'Cancel'])

    const three = confirmQuitAndCloseAllPanesDialog(3)
    expect(three.detail).toBe(
      '3 panes are running and will be closed. Vibechemy will stop its background session host and quit.'
    )

    for (const box of [zero, one, three]) {
      const combined = `${box.title ?? ''}\n${box.message}\n${box.detail}`
      expect(combined).not.toMatch(/next start|relaunch|restart|recover|restore|automatically/i)
    }
  })
})

describe('quitAndCloseAllPanes', () => {
  function makeControl(overrides: Partial<HostControl> = {}): {
    control: HostControl
    markClosed: () => void
  } {
    let isSocketClosed = false
    let resolveClosed!: () => void
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })
    const markClosed = (): void => {
      isSocketClosed = true
      resolveClosed()
    }
    const control: HostControl = {
      pid: 43210,
      closed,
      isClosed: () => isSocketClosed,
      livePaneCount: vi.fn(async () => 3),
      shutdown: vi.fn(async () => {
        markClosed()
      }),
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => 'gone'),
      ...overrides
    }
    return { control, markClosed }
  }

  it('queries census, includes the count in the confirmation dialog, shuts down, waits for socket + pid exit, then quits', async () => {
    const { control } = makeControl()
    let aliveChecks = 0
    const isPidAlive = vi.fn(() => ++aliveChecks < 3)
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => 0)
    const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform,
      showError,
      quit,
      isPidAlive,
      sleep: async () => {}
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 3 })
    expect(control.livePaneCount).toHaveBeenCalledTimes(2)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(confirm.mock.calls[0]?.[0].detail).toContain('3 panes are running and will be closed.')
    expect(control.shutdown).toHaveBeenCalledTimes(1)
    expect(isPidAlive).toHaveBeenCalledWith(43210)
    expect(aliveChecks).toBe(3)
    expect(inform).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('does nothing when the user cancels the confirmation dialog', async () => {
    const { control } = makeControl()
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 1,
      inform: async () => {},
      showError,
      quit,
      isPidAlive: () => true
    })

    expect(result).toEqual({ outcome: 'cancelled', livePanes: 3 })
    expect(control.shutdown).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('shows an error dialog and does NOT quit when census fails while the connection is still open', async () => {
    const { control } = makeControl({
      livePaneCount: vi.fn(async () => {
        throw new Error('Session host request timed out')
      })
    })
    const confirm = vi.fn(async () => 0)
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({ control, confirm, inform: async () => {}, showError, quit })

    expect(result.outcome).toBe('failed')
    expect(confirm).not.toHaveBeenCalled()
    expect(control.shutdown).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
    expect(showError).toHaveBeenCalledTimes(1)
    expect(showError.mock.calls[0]?.[0]).toBe('Could not stop session host')
    expect(showError.mock.calls[0]?.[1]).toContain('Session host request timed out')
  })

  it('reports observed host shutdown error without claiming the host did not stop, and does NOT quit', async () => {
    const { control } = makeControl({
      shutdown: vi.fn(async () => {
        throw new Error('Program refused to stop')
      })
    })
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit,
      isPidAlive: () => false
    })

    expect(result.outcome).toBe('failed')
    expect(quit).not.toHaveBeenCalled()
    const expected = shutdownFailureDialog(
      'The session host reported an error during shutdown: Program refused to stop.',
      'Session host shutdown error'
    )
    expect(showError).toHaveBeenCalledWith(expected.title, expected.body)
    expect(expected.body).not.toContain('host did not stop')
  })

  it('shows an error dialog and does NOT quit when shutdown hangs past the deadline', async () => {
    const { control } = makeControl({
      shutdown: vi.fn(() => new Promise<void>(() => {}))
    })
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit,
      shutdownTimeoutMs: 25
    })

    expect(result.outcome).toBe('failed')
    expect(quit).not.toHaveBeenCalled()
    expect(showError).toHaveBeenCalledTimes(1)
    expect(showError.mock.calls[0]?.[1]).toContain('Timed out')
  })

  it('checks process identity when PID stays alive past deadline: quits on PID reuse (not-ours) and stays open on ours/unknown', async () => {
    // 1. Windows PID reuse during wait -> inspectProcess says not-ours -> quits cleanly!
    const reused = makeControl({
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => 'not-ours')
    })
    let clock = 0
    const quitReused = vi.fn()
    const errReused = vi.fn()
    const resReused = await quitAndCloseAllPanes({
      control: reused.control,
      confirm: async () => 0,
      inform: async () => {},
      showError: errReused,
      quit: quitReused,
      shutdownTimeoutMs: 100,
      isPidAlive: () => true,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      }
    })
    expect(resReused).toEqual({ outcome: 'quit', livePanes: 3 })
    expect(errReused).not.toHaveBeenCalled()
    expect(quitReused).toHaveBeenCalledTimes(1)

    // 2. Host process is genuinely still ours past deadline -> stays open with observed error.
    let state: HostProcessState = 'ours'
    const lingering = makeControl({
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => state)
    })
    clock = 0
    const showError = vi.fn()
    const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
    const quit = vi.fn()
    const first = await quitAndCloseAllPanes({
      control: lingering.control,
      confirm: async () => 0,
      inform,
      showError,
      quit,
      shutdownTimeoutMs: 100,
      isPidAlive: () => true,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      }
    })
    expect(first.outcome).toBe('failed')
    expect(quit).not.toHaveBeenCalled()
    expect(showError.mock.calls[0]?.[1]).toContain('session host process 43210 is still running')

    // 3. Retry after the lingering host finally finishes exiting: skips census, informs, and quits!
    state = 'gone'
    const second = await quitAndCloseAllPanes({
      control: lingering.control,
      confirm: async () => {
        throw new Error('should not prompt confirm when already disconnected and gone')
      },
      inform,
      showError,
      quit
    })
    expect(second).toEqual({ outcome: 'quit', livePanes: 0, alreadyStopped: 'gone' })
    expect(lingering.control.livePaneCount).toHaveBeenCalledTimes(2) // census skipped on retry
    expect(inform).toHaveBeenCalledWith(hostAlreadyStoppedDialog(43210, 'gone'))
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('when connection is already closed, skips census and decides strictly by process identity', async () => {
    for (const identity of ['gone', 'not-ours'] as const) {
      const { control, markClosed } = makeControl({
        inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => identity)
      })
      markClosed()
      const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
      const showError = vi.fn()
      const quit = vi.fn()

      const res = await quitAndCloseAllPanes({
        control,
        confirm: async () => {
          throw new Error('must not ask confirmation when connection is already closed')
        },
        inform,
        showError,
        quit
      })
      expect(res).toEqual({ outcome: 'quit', livePanes: 0, alreadyStopped: identity })
      expect(control.livePaneCount).not.toHaveBeenCalled()
      expect(inform).toHaveBeenCalledWith(hostAlreadyStoppedDialog(43210, identity))
      expect(showError).not.toHaveBeenCalled()
      expect(quit).toHaveBeenCalledTimes(1)
    }

    for (const [identity, expectedTitle, expectedSnippet] of [
      ['ours', 'Could not stop session host', 'session host process 43210 is still running'],
      ['unknown', 'Could not verify session host', 'identity could not be verified']
    ] as const) {
      const { control, markClosed } = makeControl({
        inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => identity)
      })
      markClosed()
      const inform = vi.fn()
      const showError = vi.fn()
      const quit = vi.fn()

      const res = await quitAndCloseAllPanes({
        control,
        confirm: async () => 0,
        inform,
        showError,
        quit
      })
      expect(res.outcome).toBe('failed')
      expect(control.livePaneCount).not.toHaveBeenCalled()
      expect(inform).not.toHaveBeenCalled()
      expect(quit).not.toHaveBeenCalled()
      expect(showError).toHaveBeenCalledTimes(1)
      expect(showError.mock.calls[0]?.[0]).toBe(expectedTitle)
      expect(showError.mock.calls[0]?.[1]).toContain(expectedSnippet)
    }
  })

  it('succeeds when the host closes the socket immediately during shutdown and the PID exits in time', async () => {
    const { control, markClosed } = makeControl({
      shutdown: vi.fn(async () => {
        markClosed()
        throw new Error('Session host disconnected')
      })
    })
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit,
      isPidAlive: () => false
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 3 })
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('shows an error dialog and does NOT quit when shutdown resolves but the socket never closes before the deadline', async () => {
    const { control } = makeControl({
      shutdown: vi.fn(async () => {})
    })
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit,
      shutdownTimeoutMs: 25
    })

    expect(result.outcome).toBe('failed')
    expect(quit).not.toHaveBeenCalled()
    expect(showError).toHaveBeenCalledTimes(1)
    expect(showError.mock.calls[0]?.[1]).toContain('Timed out')
  })

  it('shows an error dialog and does NOT quit when host control is unavailable', async () => {
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control: undefined,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit
    })

    expect(result.outcome).toBe('failed')
    expect(showError).toHaveBeenCalledTimes(1)
    expect(quit).not.toHaveBeenCalled()
  })

  it('re-runs census after confirm and asks again with the updated count when panes grew', async () => {
    const counts = [0, 1, 3, 3]
    const { control } = makeControl({
      livePaneCount: vi.fn(async () => counts.shift() ?? 3)
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => 0)
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform: async () => {},
      showError,
      quit,
      isPidAlive: () => false
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 3 })
    expect(control.livePaneCount).toHaveBeenCalledTimes(4)
    expect(confirm).toHaveBeenCalledTimes(3)
    expect(confirm.mock.calls[0]?.[0].detail).toContain('No panes are running.')
    expect(confirm.mock.calls[1]?.[0].detail).toContain('1 pane is running and will be closed.')
    expect(confirm.mock.calls[2]?.[0].detail).toContain('3 panes are running and will be closed.')
    expect(control.shutdown).toHaveBeenCalledTimes(1)
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('cancels without shutting down if panes grew while confirming and the user cancels the second prompt', async () => {
    const counts = [2, 4]
    const { control } = makeControl({
      livePaneCount: vi.fn(async () => counts.shift() ?? 4)
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>().mockResolvedValueOnce(0).mockResolvedValueOnce(1)
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform: async () => {},
      showError,
      quit
    })

    expect(result).toEqual({ outcome: 'cancelled', livePanes: 4 })
    expect(control.livePaneCount).toHaveBeenCalledTimes(2)
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(confirm.mock.calls[0]?.[0].detail).toContain('2 panes are running and will be closed.')
    expect(confirm.mock.calls[1]?.[0].detail).toContain('4 panes are running and will be closed.')
    expect(control.shutdown).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
    expect(quit).not.toHaveBeenCalled()
  })

  it('proceeds without a second dialog when the pane count shrinks while confirming', async () => {
    const counts = [3, 1]
    const { control } = makeControl({
      livePaneCount: vi.fn(async () => counts.shift() ?? 1)
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => 0)
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform: async () => {},
      showError,
      quit,
      isPidAlive: () => false
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 1 })
    expect(control.livePaneCount).toHaveBeenCalledTimes(2)
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(control.shutdown).toHaveBeenCalledTimes(1)
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('resolves by process identity if the host connection closes while the confirm dialog is open', async () => {
    const { control, markClosed } = makeControl({
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => 'gone')
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => {
      markClosed()
      return 0
    })
    const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform,
      showError,
      quit
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 0, alreadyStopped: 'gone' })
    expect(control.livePaneCount).toHaveBeenCalledTimes(1)
    expect(control.shutdown).not.toHaveBeenCalled()
    expect(inform).toHaveBeenCalledWith(hostAlreadyStoppedDialog(43210, 'gone'))
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('waits briefly for closed when census fails on a dying pipe so one click decides by process identity', async () => {
    expect(DEFAULT_CLOSE_GRACE_MS).toBe(250)
    const { control, markClosed } = makeControl({
      livePaneCount: vi.fn(async () => {
        setTimeout(() => markClosed(), 15)
        throw new Error('read ECONNRESET')
      }),
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => 'gone')
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => 0)
    const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform,
      showError,
      quit
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 0, alreadyStopped: 'gone' })
    expect(confirm).not.toHaveBeenCalled()
    expect(control.inspectProcess).toHaveBeenCalledTimes(1)
    expect(inform).toHaveBeenCalledWith(hostAlreadyStoppedDialog(43210, 'gone'))
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('waits briefly for closed on post-confirm re-census EPIPE before reporting query failure', async () => {
    let calls = 0
    const { control, markClosed } = makeControl({
      livePaneCount: vi.fn(async () => {
        calls++
        if (calls === 1) return 2
        setTimeout(() => markClosed(), 15)
        throw new Error('write EPIPE')
      }),
      inspectProcess: vi.fn<() => Promise<HostProcessState>>(async () => 'not-ours')
    })
    const confirm = vi.fn<(box: ConfirmDialog) => Promise<number>>(async () => 0)
    const inform = vi.fn<(box: InfoDialog) => Promise<void>>(async () => {})
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm,
      inform,
      showError,
      quit
    })

    expect(result).toEqual({ outcome: 'quit', livePanes: 0, alreadyStopped: 'not-ours' })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(control.shutdown).not.toHaveBeenCalled()
    expect(control.inspectProcess).toHaveBeenCalledTimes(1)
    expect(inform).toHaveBeenCalledWith(hostAlreadyStoppedDialog(43210, 'not-ours'))
    expect(showError).not.toHaveBeenCalled()
    expect(quit).toHaveBeenCalledTimes(1)
  })

  it('reports could-not-query error without checking identity when connection stays open past closeGraceMs', async () => {
    const { control } = makeControl({
      livePaneCount: vi.fn(async () => {
        throw new Error('Session host request timed out')
      })
    })
    const showError = vi.fn()
    const quit = vi.fn()

    const result = await quitAndCloseAllPanes({
      control,
      confirm: async () => 0,
      inform: async () => {},
      showError,
      quit,
      closeGraceMs: 25
    })

    expect(result.outcome).toBe('failed')
    expect(control.inspectProcess).not.toHaveBeenCalled()
    expect(showError).toHaveBeenCalledTimes(1)
    expect(showError.mock.calls[0]?.[1]).toContain('Could not query running panes')
    expect(quit).not.toHaveBeenCalled()
  })
})
