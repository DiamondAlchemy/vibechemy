import { expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { shellQuote } from '../presets/PresetRegistry'
import { newDetachedSession, paneIdentity, respawnPane, setTmuxSocket, tmuxSocket } from './tmux'

const exec = promisify(execFile)

// Needs a scratch tmux server.
it.skipIf(process.platform === 'win32')('launches and relaunches in the requested cwd after the scratch server cwd is deleted', async () => {
  const previousSocket = tmuxSocket()
  const socket = `mc-audit-cwd-${process.pid}-${randomUUID().slice(0, 8)}`
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mc-audit-cwd-')))
  const deleted = join(root, 'server-start')
  const requested = join(root, "pane space ' 日本語 café")
  mkdirSync(deleted)
  mkdirSync(requested)
  const env = { ...process.env }
  delete env.TMUX
  delete env.TMUX_PANE
  const raw = (args: string[], cwd = homedir()): Promise<{ stdout: string; stderr: string }> =>
    exec('tmux', ['-L', socket, ...args], { cwd, env, timeout: 5000 })
  const probe = (file: string): string => `/bin/pwd -P > ${shellQuote(file)}; exec /bin/sleep 120`
  const expectCwd = async (file: string, cwd: string): Promise<void> => {
    await expect.poll(() => (existsSync(file) ? readFileSync(file, 'utf8').trim() : ''), { timeout: 3000 }).toBe(cwd)
  }
  let started = false
  setTmuxSocket(socket)
  try {
    const { stdout: version } = await exec('tmux', ['-V'], { cwd: homedir() })
    // Deliberately bypass Vibechemy for the seed: the regression fixture must have a transient server cwd.
    await raw(['-f', '/dev/null', 'new-session', '-d', '-s', 'anchor', '-c', deleted, 'exec /bin/sleep 120'], deleted)
    started = true
    await raw(['set-option', '-g', 'default-shell', '/bin/sh'])
    const { stdout: pid } = await raw(['display-message', '-p', '-t', 'anchor', '#{pid}'])
    if (process.platform === 'darwin') {
      const { stdout } = await exec('/usr/sbin/lsof', ['-a', '-p', pid.trim(), '-d', 'cwd', '-Fn'], { cwd: homedir() })
      expect(stdout.split('\n')).toContain(`n${deleted}`)
    }
    rmSync(deleted, { recursive: true })
    expect(existsSync(deleted)).toBe(false)

    // The -c control can succeed on tmux 3.6b even when tmux 3.7b exposes the deleted-cwd failure.
    // Report its outcome so either version can exercise the helper path.
    const control = join(root, 'control.pwd')
    await raw(['new-session', '-d', '-s', 'control', '-c', requested, probe(control)])
    await expect.poll(() => existsSync(control)).toBe(true)
    const controlCwd = readFileSync(control, 'utf8').trim()
    console.info(
      `${version.trim()}: unguarded -c control ${controlCwd === requested ? 'honored cwd' : 'did not honor cwd'}`
    )

    for (const retain of [false, true]) {
      const name = retain ? 'retained' : 'normal'
      const output = join(root, `${name}.pwd`)
      await newDetachedSession(name, requested, probe(output), retain)
      await expectCwd(output, requested)
    }
    const pane = await paneIdentity('retained')
    expect(pane).not.toBeNull()
    // Switch and rollback use the same exact-pane helper; exercise repeated replacement in place.
    for (const name of ['switch', 'rollback']) {
      const cwd = join(requested, name)
      mkdirSync(cwd)
      const output = join(root, `${name}.pwd`)
      await respawnPane(pane!.paneId, cwd, probe(output))
      await expectCwd(output, cwd)
      expect((await paneIdentity('retained'))?.paneId).toBe(pane!.paneId)
    }
    console.info('Vibechemy helpers: normal, retained startup, exact-pane switch and rollback cwd checks passed')
  } finally {
    try {
      if (started) await raw(['kill-server'])
    } finally {
      setTmuxSocket(previousSocket)
      rmSync(root, { recursive: true, force: true })
    }
  }
}, 15000)
