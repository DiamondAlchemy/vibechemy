import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
const exec = vi.hoisted(() => {
  vi.resetModules()
  return vi.fn()
})
vi.mock('node:child_process', () => ({
  execFile: Object.assign(exec, { [Symbol.for('nodejs.util.promisify.custom')]: exec })
}))
import { isPaneLive, listInputPanes, listLiveSessions, listSessions, paneIdentity, setTmuxSocket } from './tmux'
setTmuxSocket('mc-audit-empty-unit')
function responses(...values: (string | Error)[]): void {
  exec.mockReset()
  for (const v of values) {
    if (v instanceof Error) exec.mockRejectedValueOnce(v)
    else exec.mockResolvedValueOnce({ stdout: v, stderr: '' })
  }
}
describe('empty tmux reads require independent absence evidence', () => {
  it.each([
    ['input census', listInputPanes],
    ['live census', listLiveSessions]
  ] as const)('reports an empty successful %s as unconfirmed', async (_label, read) => {
    responses('')
    expect(await read()).toMatchObject({ ok: false, error: expect.stringContaining('Empty tmux list-panes response') })
  })
  it('accepts a successful empty list-sessions on a server with zero sessions', async () => {
    responses('')
    expect(await listSessions()).toEqual([])
  })
  it.each([isPaneLive, paneIdentity])('never treats a live target as absent after an empty display', async (read) => {
    responses('', '') // successful has-session
    await expect(read('%1')).rejects.toThrow('Invalid tmux pane')
    expect(exec).toHaveBeenCalledTimes(2)
  })
  it.each([isPaneLive, paneIdentity])('propagates a failed confirmation census', async (read) => {
    responses('', new Error('fork failed'))
    await expect(read('%1')).rejects.toThrow('fork failed')
  })
})

// Verbatim display-message and list-panes stdout from the two private tmux servers.
const captures: Record<string, { live: string; dead: string; gone: string; census: string }> = JSON.parse(
  readFileSync(new URL('./contract/fixtures/tmux-pane-formats.json', import.meta.url), 'utf8')
)
describe.each([
  { version: '3.6b', livePid: 73944, deadPid: 73949 },
  { version: '3.8', livePid: 73986, deadPid: null }
])('pane formats on tmux $version', ({ version, livePid, deadPid }) => {
  const capture = captures[version]
  it('reports the live and retained pane identities and confirms a gone target', async () => {
    const gone = Object.assign(new Error(), { code: 1, stderr: "can't find session: gone\n" })
    responses(capture.live, capture.dead, capture.gone, gone)
    expect(await paneIdentity('anchor')).toEqual({ paneId: '%0', pid: livePid })
    expect(await paneIdentity('dead')).toEqual({ paneId: '%1', pid: deadPid })
    expect(await paneIdentity('gone')).toBeNull()
    expect(exec.mock.calls.at(-1)?.[1]).toContain('has-session')
  })
  it('keeps only live processes in the input census', async () => {
    responses(capture.census)
    expect(await listInputPanes()).toEqual({ ok: true, live: ['anchor'], activePids: new Map([['anchor', livePid]]) })
  })
})

it.each(['0 ', '0 x', '0 0', '1 x', '1 -1'])('rejects malformed pane identity and census fields: %s', async (row) => {
  responses(`${row} %0\n`, `${row} 1 1 anchor\n`)
  await expect(paneIdentity('anchor')).rejects.toThrow('Invalid tmux pane identity response')
  expect(await listInputPanes()).toMatchObject({
    ok: false,
    error: expect.stringContaining('Invalid tmux input census')
  })
})
