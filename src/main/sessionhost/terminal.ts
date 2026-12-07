import {
  commandInterpreter,
  filesystem,
  hostWorkingDirectory,
  isLauncherScript,
  launcherCommand,
  resolveLaunchPath,
  resolveExecutable,
  windowsArguments
} from './launch'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { fileEnvIssue, fileEnvReadMessage } from '../../shared/launch/envFromFile'
import * as pty from 'node-pty'
import { Terminal } from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import { DEFAULT_SCROLLBACK, FileEnvError, type Launch } from '../../shared/sessionhost/protocol'

export interface ProgramExit {
  exitCode: number
  signal?: number
}
export interface Program {
  readonly pid: number
  write(data: string | Buffer): void
  writeQueryReply(reply: string): void
  resize(cols: number, rows: number): void
  onData(cb: (data: string) => void): void
  onError(cb: (error: Error) => void): void
  onExit(cb: (event: ProgramExit) => void): void
  forceKill?(): void
  hasExited(): boolean
  dispose(exited: boolean): void
}
export type Spawn = (launch: Launch, cols: number, rows: number) => Program

// node-pty 1.2.0-beta.15 and 1.2.0-beta.18 discard the PTY record on natural exit.
// kill() then leaves the input pipe open. Closing it lets conhost.exe exit.
// The native pseudoconsole handle still leaks until host exit and needs an upstream fix.
function closeExitedWindowsInput(child: pty.IPty): void {
  try {
    const terminal = child as pty.IPty & { _agent?: { inSocket?: { destroy(): void } } }
    terminal._agent?.inSocket?.destroy()
  } catch {
    // The pipe may already be closed or node-pty's private fields may have changed.
  }
}

// node-pty 1.2.0-beta.15 has no public drain event for POSIX input. Its FIFO
// retains each buffer and advances offset as the kernel accepts bytes.
function queryReplyWriter(child: pty.IPty): Program['writeQueryReply'] {
  const terminal = child as pty.IPty & { _writeStream?: { _writeQueue?: { buffer: Buffer; offset: number }[] } }
  const queue = terminal._writeStream?._writeQueue
  const limit = 4096
  let remaining: number | undefined
  return (reply) => {
    if (!queue) return
    if (remaining === undefined) {
      remaining = limit
      for (const { buffer, offset } of queue) {
        remaining -= buffer.byteLength - offset
        if (remaining <= 0) break
      }
      // A single xterm parse can produce many replies before native writes can advance.
      queueMicrotask(() => {
        remaining = undefined
      })
    }
    const bytes = Buffer.byteLength(reply)
    if (bytes > remaining) return
    remaining -= bytes
    child.write(reply)
  }
}

function readEnvFile(name: string, file: string): string {
  try {
    // Opening a FIFO for a blocking read could stall every session on the host.
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      if (fstatSync(fd).isFile()) {
        // Match the trailing line feeds removed by POSIX command substitution.
        const value = readFileSync(fd, 'utf8').replace(/\n+$/, '')
        if (value && !/[\s\p{Cc}]/u.test(value)) return value
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    // Report the variable and path for open, read and close errors alike.
  }
  throw new FileEnvError(fileEnvReadMessage(name, file))
}

export function terminalEnv(
  launch: Launch,
  inherited: NodeJS.ProcessEnv,
  platform: NodeJS.Platform
): Record<string, string> {
  const key = (name: string): string => (platform === 'win32' ? name.toUpperCase() : name)
  const variables = new Map<string, [string, string]>()
  const set = (name: string, value: string): void => {
    variables.set(key(name), [name, value])
  }
  for (const [name, value] of Object.entries(inherited)) if (value !== undefined) set(name, value)
  variables.delete('ELECTRON_RUN_AS_NODE')
  for (const name of launch.unsetEnv) variables.delete(key(name))
  for (const [name, value] of Object.entries(launch.env)) set(name, value)
  const issue = fileEnvIssue(launch, platform, ['TERM'])
  if (issue) throw new FileEnvError(issue)
  for (const [name, file] of Object.entries(launch.envFromFile ?? {})) set(name, readEnvFile(name, file))
  set('TERM', 'xterm-256color')
  return Object.fromEntries(variables.values())
}

export function spawnProgram(
  launch: Launch,
  cols: number,
  rows: number,
  platform: NodeJS.Platform = process.platform,
  spawnPty: typeof pty.spawn = pty.spawn
): Program {
  const env = terminalEnv(launch, process.env, platform)
  const cwd = resolveLaunchPath(hostWorkingDirectory(), launch.cwd, platform)
  const resolved = resolveExecutable(launch.file, cwd, env, platform, filesystem)
  let file = resolved
  let args: string | string[]
  if (platform === 'win32' && isLauncherScript(resolved)) {
    // A .cmd or .bat starts only through the command interpreter, its line passed verbatim. A
    // refused path or argument throws here, before anything starts, as a missing program does. The
    // interpreter comes from this host's own environment: the launch's env and unsetEnv reach only
    // the pane's program, so they can neither choose cmd.exe nor take it away.
    const command = launcherCommand(resolved, launch.args, commandInterpreter(process.env, filesystem))
    file = command.file
    args = command.args.join(' ')
  } else {
    // For an empty argv, node-pty quotes the executable only when given an array.
    args = platform === 'win32' && launch.args.length ? windowsArguments(launch.args) : launch.args
  }
  const child = spawnPty(file, args, {
    cwd,
    env,
    cols,
    rows,
    name: 'xterm-256color'
  })
  return {
    get pid() {
      return child.pid
    },
    write: (data) => child.write(data),
    writeQueryReply: queryReplyWriter(child),
    resize: (cols, rows) => child.resize(cols, rows),
    onData: (cb) => child.onData(cb),
    onExit: (cb) => child.onExit(cb),
    onError(cb) {
      // The pinned node-pty exposes EventEmitter.on at runtime but omits it from IPty.
      const events = child as pty.IPty & { on(event: 'error', cb: (error: NodeJS.ErrnoException) => void): void }
      events.on('error', (error) => {
        if (
          error.code === 'EIO' ||
          error.code?.includes('errno 5') ||
          (platform !== 'win32' && error.code === 'EAGAIN')
        )
          return
        cb(error)
      })
    },
    hasExited() {
      // ConPTY can publish the pid after spawn. Only ESRCH proves a known pid is gone.
      if (!(child.pid > 0)) return false
      try {
        process.kill(child.pid, 0)
        return false
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'EPERM') return false
        if (code === 'ESRCH') return true
        throw error
      }
    },
    forceKill: platform === 'win32' ? undefined : () => child.kill('SIGKILL'),
    dispose(exited) {
      // ConPTY owns handles even after natural exit. On Unix never signal a reaped (reusable) pid.
      if (platform === 'win32' || !exited) child.kill() // node-pty defaults to SIGHUP on POSIX
      if (platform === 'win32' && exited) closeExitedWindowsInput(child)
    }
  }
}

// Cancel any partial escape, leave alternate, soft-reset, disable mouse tracking and encoding,
// home, erase to end of screen. RIS (Terminal.reset) would also erase primary scrollback.
export const RESPAWN_RESET = '\x18\x1b[?1049l\x1b[!p\x1b[?1003;1005;1006;1015l\x1b[H\x1b[J'

export class Screen {
  readonly term: Terminal
  private encodings = new Set<number>()
  private cursorHidden = false
  private serializer = new SerializeAddon()
  constructor(cols: number, rows: number, scrollback = DEFAULT_SCROLLBACK) {
    this.term = new Terminal({ cols, rows, scrollback, scrollOnEraseInDisplay: true, allowProposedApi: true })
    this.term.loadAddon(this.serializer)
    const parser = this.term.parser
    for (const final of ['h', 'l']) {
      parser.registerCsiHandler({ prefix: '?', final }, (params) => {
        for (const mode of params) {
          if (mode === 25) this.cursorHidden = final === 'l'
          // xterm 6 implements SGR and SGR-pixels; preserve the requested legacy
          // encoding too, without losing the native state when xterm ignores it.
          if (mode === 1006 || mode === 1016) {
            this.encodings.delete(1006)
            this.encodings.delete(1016)
          } else if (mode === 1005 || mode === 1015) {
            this.encodings.delete(1005)
            this.encodings.delete(1015)
          } else continue
          if (final === 'h') this.encodings.add(mode)
        }
        return false // observe, then let the built-in handler apply the sequence
      })
    }
    parser.registerCsiHandler({ intermediates: '!', final: 'p' }, () => {
      this.cursorHidden = false
      return false
    })
    parser.registerEscHandler({ final: 'c' }, () => {
      this.cursorHidden = false
      this.encodings.clear()
      return false
    })
  }
  flush(): Promise<void> {
    return new Promise((resolve) => this.term.write('', resolve))
  }
  capture(history: number): string {
    const { normal, active } = this.term.buffer
    const lines: string[] = []
    for (let row = -Math.min(history, normal.baseY); row < this.term.rows; row++) {
      const buffer = row < 0 ? normal : active
      lines.push((buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? '').replace(/ +$/, ''))
    }
    return lines.join('\n') + '\n'
  }
  snapshot(scrollback: number): string {
    let replay = this.serializer.serialize({ scrollback })
    for (const mode of this.encodings) replay += '\x1b[?' + mode + 'h'
    if (this.cursorHidden) replay += '\x1b[?25l'
    return replay
  }
}
