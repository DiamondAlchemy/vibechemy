import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', () => ({
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import { configureServer, setTmuxSocket } from './tmux'
import { resetClipboardCommand, resolveClipboardCommand } from './tmuxClipboard'

const host = Object.getOwnPropertyDescriptor(process, 'platform')!
const both = { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }
const wayland = { WAYLAND_DISPLAY: 'wayland-0' }
const x11 = { DISPLAY: ':0' }
const tools = ['wl-copy', 'xclip', 'xsel']
const wl = 'wl-copy >/dev/null 2>&1'
const clip = 'xclip -selection clipboard -i >/dev/null 2>&1'
const sel = 'xsel --clipboard --input >/dev/null 2>&1'

afterEach(() => {
  Object.defineProperty(process, 'platform', host)
  vi.unstubAllEnvs()
  resetClipboardCommand()
  exec.mockReset()
})

describe('tmux clipboard selection', () => {
  it.each([
    ['darwin', 'pbcopy'],
    ['win32', null]
  ] as const)('resolves %s without starting a probe', async (platform, expected) => {
    const exists = vi.fn(async () => true)
    expect(await resolveClipboardCommand({ platform, env: both, exists })).toBe(expected)
    expect(exists).not.toHaveBeenCalled()
  })

  it.each([
    { label: 'Wayland', env: wayland, installed: tools, expected: wl, probes: ['wl-copy'] },
    { label: 'X11', env: x11, installed: tools, expected: clip, probes: ['xclip'] },
    { label: 'X11 with xsel', env: x11, installed: ['xsel'], expected: sel, probes: ['xclip', 'xsel'] },
    {
      label: 'Wayland with X11 tools only',
      env: wayland,
      installed: ['xclip', 'xsel'],
      expected: null,
      probes: ['wl-copy']
    },
    { label: 'X11 with only wl-copy', env: x11, installed: ['wl-copy'], expected: null, probes: ['xclip', 'xsel'] },
    { label: 'headless', env: {}, installed: tools, expected: null, probes: [] },
    { label: 'Wayland with XWayland', env: both, installed: tools, expected: wl, probes: ['wl-copy'] },
    { label: 'XWayland fallback', env: both, installed: ['xclip'], expected: clip, probes: ['wl-copy', 'xclip'] }
  ])('selects a reachable clipboard on $label', async ({ env, installed, expected, probes }) => {
    const exists = vi.fn(async (name: string) => installed.includes(name))
    expect(await resolveClipboardCommand({ platform: 'linux', env, exists })).toBe(expected)
    expect(exists.mock.calls.map(([name]) => name)).toEqual(probes)
  })

  it('shares one positional PATH probe, retries a miss on the next spawn and caches the found tool', async () => {
    Object.defineProperty(process, 'platform', { ...host, value: 'linux' })
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
    vi.stubEnv('DISPLAY', '')
    exec.mockRejectedValueOnce(new Error('tool missing')).mockResolvedValue({})
    expect(await Promise.all([resolveClipboardCommand(), resolveClipboardCommand()])).toEqual([null, null])
    expect(await resolveClipboardCommand({ platform: 'darwin' })).toBe('pbcopy')
    expect(exec).toHaveBeenCalledTimes(1)
    expect(exec).toHaveBeenCalledWith('sh', ['-c', 'command -v "$1" >/dev/null 2>&1', '_', 'wl-copy'], {
      cwd: homedir(),
      timeout: 5000
    })
    expect(await resolveClipboardCommand()).toBe(wl)
    expect(await resolveClipboardCommand()).toBe(wl)
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('keeps a new cached tool when a probe started before reset finally misses', async () => {
    Object.defineProperty(process, 'platform', { ...host, value: 'linux' })
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-0')
    vi.stubEnv('DISPLAY', '')
    let missing!: (error: Error) => void
    const pending = new Promise((_, reject) => {
      missing = reject
    })
    exec.mockReturnValueOnce(pending).mockResolvedValue({})
    const first = resolveClipboardCommand()
    resetClipboardCommand()
    expect(await resolveClipboardCommand()).toBe(wl)
    missing(new Error('old probe missed'))
    expect(await first).toBeNull()
    expect(await resolveClipboardCommand()).toBe(wl)
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('emits the complete pre-rework Darwin configuration in order', async () => {
    Object.defineProperty(process, 'platform', { ...host, value: 'darwin' })
    const socket = 'mc-darwin-config-unit'
    setTmuxSocket(socket)
    const commands: string[][] = JSON.parse(
      readFileSync(new URL('./contract/fixtures/tmux-darwin-config.json', import.meta.url), 'utf8')
    )
    // Captured before this change, with two windows so the single, chained size release is also compared.
    exec.mockImplementation(async (_file: string, args: string[]) => ({
      stdout: args[2] === 'list-windows' ? '@0\n@1\n' : '',
      stderr: ''
    }))
    await configureServer()
    expect(exec.mock.calls.map(([file, args]) => [file, args])).toEqual(
      commands.map((args) => ['tmux', ['-L', socket, ...args]])
    )
  })

  it('clears drag-release in both copy-mode tables on headless Linux and keeps click-to-cancel', async () => {
    Object.defineProperty(process, 'platform', { ...host, value: 'linux' })
    vi.stubEnv('WAYLAND_DISPLAY', '')
    vi.stubEnv('DISPLAY', '')
    setTmuxSocket('mc-headless-config-unit')
    exec.mockResolvedValue({ stdout: '', stderr: '' })
    await configureServer()
    const mouse = exec.mock.calls.map(([, args]) => args.slice(2) as string[]).filter((args) => args.includes('-T'))
    expect(mouse).toEqual(
      ['copy-mode', 'copy-mode-vi'].flatMap((table) => [
        ['unbind-key', '-T', table, 'MouseDragEnd1Pane'],
        ['bind-key', '-T', table, 'MouseDown1Pane', 'send-keys', '-X', 'cancel']
      ])
    )
  })
})
