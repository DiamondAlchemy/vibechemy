import { removeHostTestDirectory } from '../../sessionhost/fixtures/teardown'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CAPTURE_CASES, CAPTURE_HISTORY, CAPTURE_SIZE } from './captureCases'
import type { ContractBackend, ContractGap, Launch, Size, Viewer } from './types'

export type { ContractGap } from './types'

const PROBE = fileURLToPath(new URL('./fixtures/probe.mjs', import.meta.url))
const HUPSHELL = fileURLToPath(new URL('./fixtures/hupshell.mjs', import.meta.url))
const SIZE: Size = { cols: 40, rows: 6 }
const TIMEOUT_MS = 5000

/** What the probe fixture accepts (fixtures/probe.mjs). */
interface ProbeConfig {
  print?: string
  printBase64?: string
  exitCode?: number
  echoInput?: boolean
  onInput?: string
}

interface Probe {
  name: string
  launch: Launch
  /** Every byte the program received, read from its log outside the terminal. */
  received(): Buffer
  /** The sizes the program has read, oldest first. */
  sizes(): string[]
  pid(): number
  parentPidAtStart(): number
  ready(): boolean
}

async function waitFor(probe: () => boolean | Promise<boolean>, what: string, ms = TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await probe())) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

const readOr = (path: string, fallback: string): string => (existsSync(path) ? readFileSync(path, 'utf8') : fallback)

/** tmux stamps the exit time on the dead-pane line; everything else on it is pinned. */
const undated = (screen: string): string => screen.replace(/(Pane is dead \(status \d+, )[^\n]*/g, '$1<time>')

type ContractOptions = { knownGaps?: ContractGap[] } & (
  | { backend: 'host' }
  | { backend: 'tmux'; retainsDeadPid: (name: string) => boolean; pastedEscape: () => string }
)

/**
 * Registers the session backend contract against `makeBackend`. Expected values are what tmux
 * 3.6b does today, measured, including where it surprises. A different backend that fails one of
 * these has a behaviour difference to decide on; tests tagged [host differs] are the capture
 * cases the session host differs on. A test whose gap is listed in `knownGaps` is expected to
 * fail for this backend, and goes red the day the backend starts meeting it.
 *
 * Where a tmux behaviour is a quirk nobody relies on, the contract states the
 * weaker rule every backend meets, and the exact tmux behaviour is pinned beside it in a test tagged
 * [tmux exactly], registered only for the tmux backend (`tmux.contract.test.ts`).
 */
export function defineSessionBackendContract(
  label: string,
  makeBackend: () => ContractBackend | Promise<ContractBackend>,
  options: ContractOptions
): void {
  const gap = (id: ContractGap): typeof it | typeof it.fails => (options.knownGaps?.includes(id) ? it.fails : it)
  const exact = (name: string, fn: () => Promise<void>): void => {
    if (options.backend === 'tmux') it(`${name} [tmux exactly]`, fn)
  }
  const retainsDeadPid = (name: string): boolean => options.backend === 'host' || options.retainsDeadPid(name)

  /** zsh replaces itself with the last command. bash and sh can stay as the program's parent.
   * The product finds the agent by walking the pane's descendants in src/main/sessions/claudeSession.ts. */
  function expectPanePid(panePid: number | null | undefined, program: Probe, exited = false): void {
    const pid = program.pid()
    expect(pid).toBeGreaterThan(0)
    let expected = pid
    if (panePid !== pid && options.backend === 'tmux') {
      // ps can inspect a live child. A probe which already exited recorded its parent while it was alive.
      if (exited) expected = program.parentPidAtStart()
      else {
        const parent = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8', timeout: TIMEOUT_MS })
        expected = Number(parent.trim())
      }
      expect(expected).toBeGreaterThan(0)
    }
    expect(panePid).toBe(expected)
  }

  describe(`session backend contract: ${label}`, { timeout: 30000 }, () => {
    let backend: ContractBackend
    let dir: string
    let serial = 0
    const strays: number[] = []
    const viewers: Viewer[] = []

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), 'mc-contract-'))
      backend = await makeBackend()
    })

    afterEach(async () => {
      for (const viewer of viewers.splice(0)) viewer.close()
      await backend.dispose()
      for (const pid of strays.splice(0)) {
        if (alive(pid)) process.kill(pid, 'SIGKILL')
        await waitFor(() => !alive(pid), `stray pid ${pid} to end`)
      }
      await removeHostTestDirectory(dir)
    })

    function probe(config: ProbeConfig = {}, cwd = dir): Probe {
      const name = `contract_${process.pid}_${serial++}`
      const files = {
        log: join(dir, `${name}.log`),
        sizes: join(dir, `${name}.sizes`),
        pid: join(dir, `${name}.pid`),
        ready: join(dir, `${name}.ready`)
      }
      return {
        name,
        launch: { file: process.execPath, args: [PROBE, JSON.stringify({ ...config, ...files })], cwd, env: {} },
        received: () => (existsSync(files.log) ? readFileSync(files.log) : Buffer.alloc(0)),
        sizes: () => readOr(files.sizes, '').split('\n').filter(Boolean),
        pid: () => Number(readFileSync(files.pid, 'utf8').split(' ')[0]),
        parentPidAtStart: () => Number(readFileSync(files.pid, 'utf8').split(' ')[1]),
        ready: () => existsSync(files.ready)
      }
    }

    /** A probe that respawns into an existing session gets fresh files under the session's name. */
    function respawnProbe(name: string, config: ProbeConfig = {}): Probe {
      const next = probe(config)
      return { ...next, name }
    }

    async function start(config: ProbeConfig = {}, size = SIZE): Promise<Probe> {
      const p = probe(config)
      await backend.create(p.name, p.launch, size)
      await waitFor(p.ready, `${p.name} to start`)
      return p
    }

    /** Another live session on the same backend, as the app nearly always has. */
    async function neighbour(): Promise<void> {
      await start()
    }

    async function dead(name: string): Promise<void> {
      await waitFor(async () => !(await backend.isLive(name)), `${name} to die`)
    }

    /** Send `z` after the input under test: once it arrives, everything before it has too. */
    async function receivedBefore(p: Probe, from: number): Promise<string> {
      await backend.key(p.name, 'z')
      await waitFor(() => p.received().length > from && p.received().at(-1) === 0x7a, `${p.name} to receive z`)
      return p.received().subarray(from, -1).toString('utf8')
    }

    async function view(name: string, size: Size): Promise<{ viewer: Viewer; seen: () => string }> {
      const viewer = await backend.openViewer(name, size)
      viewers.push(viewer)
      let seen = ''
      viewer.onData((data) => (seen += data))
      return { viewer, seen: () => seen }
    }

    describe('a. create', () => {
      it('shows the program output, lists the session as live, and reports the program or shell PID', async () => {
        const p = await start({ print: 'hello\r\n' })
        expect(await backend.capture(p.name, 0)).toBe('hello\n\n\n\n\n\n')
        const identity = await backend.identity(p.name)
        expect(identity?.pid).toBeGreaterThan(0)
        expectPanePid(identity?.pid, p)
        expect(await backend.census()).toContain(p.name)
        expect(await backend.has(p.name)).toBe(true)
        expect(await backend.isLive(p.name)).toBe(true)
      })

      it('passes the environment and arguments through as given, quotes and spaces included', async () => {
        const name = `contract_${process.pid}_env`
        const script = "process.stdout.write(process.env.CONTRACT_VALUE + '|' + process.argv[1] + '\\r\\n')"
        const launch = {
          file: process.execPath,
          args: ['-e', `${script}; setInterval(() => {}, 1 << 30)`, "it's an $ARG"],
          cwd: dir,
          env: { CONTRACT_VALUE: 'a "quoted" $value' }
        }
        await backend.create(name, launch, SIZE)
        await waitFor(async () => (await backend.capture(name, 0)).includes('|'), 'the program output')
        expect(await backend.capture(name, 0)).toBe('a "quoted" $value|it\'s an $ARG\n\n\n\n\n\n')
      })

      it('starts the program at the requested size', async () => {
        const p = await start({}, { cols: 57, rows: 13 })
        expect(p.sizes()).toEqual(['57x13'])
      })
    })

    describe('b. a program that dies at startup (prints one line, exits 3)', () => {
      async function dying(): Promise<Probe> {
        const p = probe({ print: 'dying\r\n', exitCode: 3 })
        await backend.create(p.name, p.launch, SIZE)
        await dead(p.name)
        return p
      }

      gap('b.deadLine')(
        'keeps the session, dead, with the dead-pane line on the last row and its own line one row up in history',
        async () => {
          const p = await dying()
          expect(undated(await backend.capture(p.name, 0))).toBe('\n\n\n\n\nPane is dead (status 3, <time>\n')
          expect(undated(await backend.capture(p.name, 5))).toBe('dying\n\n\n\n\n\nPane is dead (status 3, <time>\n')
          expect(await backend.has(p.name)).toBe(true)
          expect(await backend.isLive(p.name)).toBe(false)
        }
      )

      it('leaves the dead session out of the census and keeps its pane identity', async () => {
        const p = await dying()
        expect(await backend.census()).not.toContain(p.name)
        const identity = await backend.identity(p.name)
        expect(identity?.id).toMatch(/./)
        // 3.6b keeps the pane PID after exit. 3.8 reports an empty PID field for the retained pane.
        if (retainsDeadPid(p.name)) expectPanePid(identity?.pid, p, true)
        else expect(identity?.pid).toBeNull()
      })

      it('release of a session that is already dead keeps it or removes it; then no session is left', async () => {
        const p = await dying()
        await backend.release(p.name)
        expect(await backend.isLive(p.name)).toBe(false)
        if (await backend.has(p.name)) await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
      })

      exact('release does not remove a session that is already dead; kill does', async () => {
        const p = await dying()
        await backend.release(p.name)
        expect(await backend.has(p.name)).toBe(true)
        expect(await backend.isLive(p.name)).toBe(false)
        await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
      })

      it('after release, a program that then exits takes its session with it', async () => {
        // Not about the last session: a neighbour keeps a backend that winds down when empty running.
        await neighbour()
        const p = await start({ onInput: 'bye\r\n', exitCode: 0 })
        await backend.release(p.name)
        await backend.key(p.name, 'Enter')
        await waitFor(async () => !(await backend.has(p.name)), `${p.name} to be removed`)
        expect(await backend.isLive(p.name)).toBe(false)
      })
    })

    describe('c. a program that cannot start', () => {
      async function failure(launch: Launch, name: string): Promise<{ threw?: string; screen?: string }> {
        try {
          await backend.create(name, launch, SIZE)
        } catch (error) {
          return { threw: String(error) }
        }
        await dead(name)
        return { screen: await backend.capture(name, 100) }
      }
      const missingProgram = (): Launch => ({ file: join(dir, 'no-such-program'), args: [], cwd: dir, env: {} })
      const missingDir = (): Launch => ({ file: process.execPath, args: ['-e', '0'], cwd: join(dir, 'nodir'), env: {} })

      it('a missing executable: the caller learns it is missing, and no live session is left', async () => {
        const name = `contract_${process.pid}_noprog`
        const launch = missingProgram()
        const outcome = await failure(launch, name)
        if (outcome.threw !== undefined) {
          expect(outcome.threw).toMatch(/not found|no such file or directory|ENOENT/i)
        } else {
          const screen = outcome.screen!.replace(/\n/g, '')
          expect(screen).toMatch(/no such file or directory|not found/i)
          expect(screen).toContain(launch.file)
          expect(screen).toMatch(/status 127/)
        }
        expect(await backend.isLive(name)).toBe(false)
      })

      exact("a missing executable: a dead session, status 127, the login shell's error on screen", async () => {
        const launch = missingProgram()
        const outcome = await failure(launch, `contract_${process.pid}_noprog`)
        expect(outcome.threw).toBeUndefined()
        const screen = outcome.screen!
        expect(screen.replace(/\n/g, '')).toMatch(/no such file or directory/i)
        expect(screen.replace(/\n/g, '')).toContain(launch.file)
        expect(undated(screen)).toMatch(/Pane is dead \(status 127, <time>\n$/)
      })

      it('a missing working directory, alone on the server: create rejects and leaves no session', async () => {
        const name = `contract_${process.pid}_nodir`
        const outcome = await failure(missingDir(), name)
        expect(outcome.threw).toBeDefined()
        expect(await backend.has(name)).toBe(false)
      })

      exact(
        'a missing working directory, alone on the server: create throws "no server running", no reason, no session',
        async () => {
          const name = `contract_${process.pid}_nodir`
          const launch = missingDir()
          const outcome = await failure(launch, name)
          // The placeholder dies at once and the last session takes the server down. Which step of
          // the start then fails (server configuration, the size pin) depends on when it dies.
          expect(outcome.threw).toMatch(
            /^Error: Command failed: tmux [^\n]+\n(no server running on |server exited unexpectedly)/
          )
          expect(outcome.threw).not.toContain(launch.cwd)
          expect(await backend.has(name)).toBe(false)
        }
      )

      it('a missing working directory, beside another session: create rejects and leaves no session', async () => {
        await neighbour()
        const name = `contract_${process.pid}_nodir`
        const outcome = await failure(missingDir(), name)
        expect(outcome.threw).toBeDefined()
        expect(await backend.has(name)).toBe(false)
      })

      exact(
        'a missing working directory, beside another session: create throws "no such window", no session',
        async () => {
          await neighbour()
          const name = `contract_${process.pid}_nodir`
          const launch = missingDir()
          const outcome = await failure(launch, name)
          expect(outcome.threw).toMatch(new RegExp(`\nno such window: ${name}\n$`))
          // The only trace of the reason: the directory, echoed inside the failed command.
          expect(outcome.threw).toContain(launch.cwd)
          expect(outcome.threw).not.toMatch(/no such file or directory/i)
          expect(await backend.has(name)).toBe(false)
        }
      )

      gap('c.reason')('the caller can learn the reason, from the screen or the thrown error', async () => {
        const reason = /no such file or directory|no such directory|ENOENT|not found|status 127/i
        expect(Object.values(await failure(missingProgram(), `contract_${process.pid}_why1`)).join('')).toMatch(reason)
        expect(Object.values(await failure(missingDir(), `contract_${process.pid}_why2`)).join('')).toMatch(reason)
      })
    })

    describe('d. capture format (40x6 screen)', () => {
      for (const c of CAPTURE_CASES) {
        const captured = async (): Promise<string[]> => {
          const printBase64 = c.bytes ? Buffer.from(c.bytes).toString('base64') : undefined
          const p = await start({ print: c.text, printBase64 }, CAPTURE_SIZE)
          const got: string[] = []
          for (const history of CAPTURE_HISTORY) got.push(await backend.capture(p.name, history))
          return got
        }
        const weaker = c.weaker
        if (weaker) {
          it(weaker.name, async () => expect([c.expected, weaker.also]).toContainEqual(await captured()))
          exact(c.name, async () => expect(await captured()).toEqual(c.expected))
          continue
        }
        const tag = c.gap ? ' [host differs]' : ''
        ;(c.gap ? gap(c.gap) : it)(`${c.name}${tag}`, async () => expect(await captured()).toEqual(c.expected))
      }
    })

    describe('e. paste', () => {
      const cases: { name: string; text: string; plain: string; bracketed: string }[] = [
        {
          name: 'line feeds become carriage returns',
          text: 'a\u03bb\nb',
          plain: 'a\u03bb\rb',
          bracketed: 'a\u03bb\rb'
        },
        { name: 'CRLF becomes two carriage returns', text: 'x\r\ny\r\n', plain: 'x\r\ry\r\r', bracketed: 'x\r\ry\r\r' },
        {
          name: 'an embedded end-of-paste marker follows the backend paste policy',
          text: 'in\x1b[201~side',
          plain: 'in\x1b[201~side',
          bracketed: 'in\x1b[201~side'
        }
      ]
      for (const mode of ['plain', 'bracketed'] as const) {
        const print = mode === 'bracketed' ? '\x1b[?2004h' : ''
        const wrap = (text: string): string => (mode === 'bracketed' ? `\x1b[200~${text}\x1b[201~` : text)

        for (const c of cases) {
          it(`${mode}: ${c.name}`, async () => {
            const p = await start({ print })
            await backend.paste(p.name, c.text)
            // 3.6b delivers the embedded ESC byte. 3.8 makes it printable as ^[. Both frame only on request.
            const expected =
              options.backend === 'tmux' && c[mode].includes('\x1b')
                ? c[mode].replaceAll('\x1b', options.pastedEscape())
                : c[mode]
            expect(await receivedBefore(p, 0)).toBe(wrap(expected))
          })
        }

        it(`${mode}: 64 KiB arrives whole, nothing appended`, async () => {
          const p = await start({ print })
          await backend.paste(p.name, 'k'.repeat(65535) + '\n')
          expect(await receivedBefore(p, 0)).toBe(wrap('k'.repeat(65535) + '\r'))
        })

        it(`${mode}: an empty text delivers nothing (the paste may resolve or reject)`, async () => {
          const p = await start({ print })
          await backend.paste(p.name, '').catch(() => {})
          expect(await receivedBefore(p, 0)).toBe('')
        })

        exact(`${mode}: an empty text is refused ("no buffer") and the program receives nothing`, async () => {
          const p = await start({ print })
          await expect(backend.paste(p.name, '')).rejects.toThrow(/no buffer/)
          expect(await receivedBefore(p, 0)).toBe('')
        })
      }
    })

    describe('f. keys', () => {
      const keys: [string, string, string][] = [
        ['Enter', '\r', '\r'],
        ['Escape', '\x1b', '\x1b'],
        ['Tab', '\t', '\t'],
        ['Space', ' ', ' '],
        ['Up', '\x1b[A', '\x1bOA'],
        ['Down', '\x1b[B', '\x1bOB'],
        ['Left', '\x1b[D', '\x1bOD'],
        ['Right', '\x1b[C', '\x1bOC'],
        ['a', 'a', 'a'],
        ['7', '7', '7']
      ]
      for (const mode of ['normal', 'application-cursor'] as const) {
        const print = mode === 'application-cursor' ? '\x1b[?1h' : ''
        for (const [key, normal, application] of keys) {
          it(`${mode}: ${key} sends ${JSON.stringify(mode === 'normal' ? normal : application)}`, async () => {
            const p = await start({ print })
            await backend.key(p.name, key)
            expect(await receivedBefore(p, 0)).toBe(mode === 'normal' ? normal : application)
          })
        }
      }

      it('a bare word that is not a key name is refused, or typed as exactly its letters', async () => {
        const p = await start()
        const refused = await backend.key(p.name, 'NotAKey').then(
          () => false,
          () => true
        )
        expect(await receivedBefore(p, 0)).toBe(refused ? '' : 'NotAKey')
      })

      exact('a bare word that is not a key name is typed as its letters', async () => {
        const p = await start()
        await backend.key(p.name, 'NotAKey')
        expect(await receivedBefore(p, 0)).toBe('NotAKey')
      })

      for (const key of ['a b', 'C-c', '0', '']) {
        gap(key === '0' ? 'f.refusedZero' : 'f.refusedMessage')(
          `${JSON.stringify(key)} is refused and the program receives nothing`,
          async () => {
            const p = await start()
            await expect(backend.key(p.name, key)).rejects.toThrow(/not a bare key name/)
            expect(await receivedBefore(p, 0)).toBe('')
          }
        )
      }
    })

    describe('g. respawn', () => {
      it('keeps the id, changes the pid', async () => {
        const p = await start()
        const before = await backend.identity(p.name)
        const next = respawnProbe(p.name)
        await backend.respawn(p.name, next.launch)
        await waitFor(next.ready, 'the respawned program')
        const after = await backend.identity(p.name)
        expect(after?.id).toBe(before?.id)
        expect(after?.pid).not.toBe(before?.pid)
        expectPanePid(after?.pid, next)
      })

      it('clears the visible screen and keeps earlier history; the rows that were visible are gone', async () => {
        const p = await start({ print: Array.from({ length: 10 }, (_, i) => `old-${i}\r\n`).join('') })
        const next = respawnProbe(p.name, { print: 'new\r\n' })
        await backend.respawn(p.name, next.launch)
        await waitFor(next.ready, 'the respawned program')
        expect(await backend.capture(p.name, 0)).toBe('new\n\n\n\n\n\n')
        expect(await backend.capture(p.name, 20)).toBe('old-0\nold-1\nold-2\nold-3\nold-4\nnew\n\n\n\n\n\n')
      })

      it('resets modes: after bracketed paste and application cursor, the new program gets plain paste and arrows', async () => {
        const p = await start({ print: '\x1b[?2004h\x1b[?1h' })
        const next = respawnProbe(p.name)
        await backend.respawn(p.name, next.launch)
        await waitFor(next.ready, 'the respawned program')
        await backend.paste(p.name, 'p\nq')
        await backend.key(p.name, 'Up')
        expect(await receivedBefore(next, 0)).toBe('p\rq\x1b[A')
      })

      it('brings a dead, kept session back to life', async () => {
        const p = probe({ print: 'dying\r\n', exitCode: 3 })
        await backend.create(p.name, p.launch, SIZE)
        await dead(p.name)
        const next = respawnProbe(p.name, { print: 'again\r\n' })
        await backend.respawn(p.name, next.launch)
        await waitFor(next.ready, 'the respawned program')
        expect(await backend.isLive(p.name)).toBe(true)
        expect(await backend.census()).toContain(p.name)
        expect(await backend.capture(p.name, 0)).toBe('again\n\n\n\n\n\n')
      })

      gap('b.deadLine')('a program that dies right after a respawn leaves its output readable', async () => {
        const p = await start()
        const next = respawnProbe(p.name, { print: 'gone-fast\r\n', exitCode: 4 })
        await backend.respawn(p.name, next.launch)
        await dead(p.name)
        expect(await backend.has(p.name)).toBe(true)
        expect(undated(await backend.capture(p.name, 5))).toBe('gone-fast\n\n\n\n\n\nPane is dead (status 4, <time>\n')
      })
    })

    describe('h. kill', () => {
      it('removes the session and ends its program', async () => {
        const p = await start()
        const pid = p.pid()
        await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
        await waitFor(() => !alive(pid), `pid ${pid} to end`)
      })

      // POSIX job control: on Windows a detached job gets its own console and outlives the terminal.
      it.skipIf(process.platform === 'win32')(
        "ends a shell-like program's background job (it hangs the job up on SIGHUP)",
        async () => {
          // Not about the last session: a neighbour keeps a backend that winds down when empty running.
          await neighbour()
          const name = `contract_${process.pid}_hup`
          const pids = join(dir, 'hupshell.pids')
          await backend.create(name, { file: process.execPath, args: [HUPSHELL, pids], cwd: dir, env: {} }, SIZE)
          await waitFor(() => existsSync(pids), 'the job to start')
          const [shell, job] = readFileSync(pids, 'utf8').split(' ').map(Number)
          strays.push(job)
          await backend.kill(name)
          await waitFor(() => !alive(shell) && !alive(job), 'the shell and its job to end')
        }
      )

      it('a second kill, beside another session, leaves no session (it may resolve or reject)', async () => {
        await neighbour()
        const p = await start()
        await backend.kill(p.name)
        await backend.kill(p.name).catch(() => {})
        expect(await backend.has(p.name)).toBe(false)
      })

      exact('a second kill, beside another session, rejects with "can\'t find session"', async () => {
        await neighbour()
        const p = await start()
        await backend.kill(p.name)
        await expect(backend.kill(p.name)).rejects.toThrow(/\ncan't find session: contract_\d+_\d+\n$/)
      })

      it('a second kill of the last session leaves no session (it may resolve or reject)', async () => {
        const p = await start()
        await backend.kill(p.name)
        await backend.kill(p.name).catch(() => {})
        expect(await backend.has(p.name)).toBe(false)
      })

      exact('a second kill of the last session rejects with "no server running"', async () => {
        const p = await start()
        await backend.kill(p.name)
        await expect(backend.kill(p.name)).rejects.toThrow(/\nno server running on /)
      })

      it('the working directory can be deleted right after', async () => {
        const cwd = join(dir, 'worktree')
        mkdirSync(cwd)
        const p = probe({}, cwd)
        await backend.create(p.name, p.launch, SIZE)
        await waitFor(p.ready, `${p.name} to start`)
        await backend.kill(p.name)
        rmSync(cwd, { recursive: true })
        expect(existsSync(cwd)).toBe(false)
      })
    })

    describe('i. has, isLive, census and identity across a session life', () => {
      it('live: has, live, in the census, has an identity', async () => {
        const p = await start()
        expect(await backend.has(p.name)).toBe(true)
        expect(await backend.isLive(p.name)).toBe(true)
        expect(await backend.census()).toContain(p.name)
        expect(await backend.identity(p.name)).not.toBeNull()
      })

      it('dead but kept: has, not live, not in the census, still has an identity', async () => {
        const p = await start({ onInput: 'finished', exitCode: 0 })
        const liveIdentity = await backend.identity(p.name)
        expectPanePid(liveIdentity?.pid, p)
        await backend.key(p.name, 'x')
        await dead(p.name)
        expect(await backend.has(p.name)).toBe(true)
        expect(await backend.isLive(p.name)).toBe(false)
        expect(await backend.census()).not.toContain(p.name)
        const retained = await backend.identity(p.name)
        expect(retained?.id).toBe(liveIdentity!.id)
        expect(retained?.pid).toBe(retainsDeadPid(p.name) ? liveIdentity!.pid : null)
      })

      it('gone: not has, not live, not in the census, no identity; capture, paste and key reject', async () => {
        await neighbour()
        const p = await start()
        await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
        expect(await backend.isLive(p.name)).toBe(false)
        expect(await backend.census()).not.toContain(p.name)
        expect(await backend.identity(p.name)).toBeNull()
        await expect(backend.capture(p.name, 0)).rejects.toThrow()
        await expect(backend.paste(p.name, 'x')).rejects.toThrow()
        await expect(backend.key(p.name, 'Enter')).rejects.toThrow()
      })

      exact(
        'gone: not has, not live, not in the census, no identity; capture, paste and key reject with "can\'t find pane"',
        async () => {
          await neighbour()
          const p = await start()
          await backend.kill(p.name)
          expect(await backend.has(p.name)).toBe(false)
          expect(await backend.isLive(p.name)).toBe(false)
          expect(await backend.census()).not.toContain(p.name)
          expect(await backend.identity(p.name)).toBeNull()
          await expect(backend.capture(p.name, 0)).rejects.toThrow(/\ncan't find pane: contract_\d+_\d+\n$/)
          await expect(backend.paste(p.name, 'x')).rejects.toThrow(/\ncan't find pane: contract_\d+_\d+\n$/)
          await expect(backend.key(p.name, 'Enter')).rejects.toThrow(/\ncan't find pane: contract_\d+_\d+\n$/)
        }
      )

      it('gone with the last session: the same answers, and capture rejects', async () => {
        const p = await start()
        await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
        expect(await backend.isLive(p.name)).toBe(false)
        expect(await backend.census()).toEqual([])
        expect(await backend.identity(p.name)).toBeNull()
        await expect(backend.capture(p.name, 0)).rejects.toThrow()
      })

      exact('gone with the last session: the same answers, and capture rejects with "no server running"', async () => {
        const p = await start()
        await backend.kill(p.name)
        expect(await backend.has(p.name)).toBe(false)
        expect(await backend.isLive(p.name)).toBe(false)
        expect(await backend.census()).toEqual([])
        expect(await backend.identity(p.name)).toBeNull()
        await expect(backend.capture(p.name, 0)).rejects.toThrow(/\nno server running on /)
      })

      it('the census is empty when nothing was ever created', async () => {
        expect(await backend.census()).toEqual([])
      })
    })

    describe('j. the viewer', () => {
      it('shows the current screen, then live output', async () => {
        const p = await start({ print: 'BEFORE\r\n', echoInput: true })
        const { seen } = await view(p.name, { cols: 50, rows: 10 })
        await waitFor(() => seen().includes('BEFORE'), 'the current screen')
        await backend.paste(p.name, 'x')
        await waitFor(() => seen().includes('IN "x"'), 'live output')
        expect(seen().indexOf('BEFORE')).toBeLessThan(seen().indexOf('IN "x"'))
      })

      it('once attached, what it writes reaches the program unchanged', async () => {
        const p = await start({ print: 'ATTACHED\r\n' })
        const { viewer, seen } = await view(p.name, { cols: 50, rows: 10 })
        // Before the viewer's own client is attached, its terminal is still cooked (CR becomes LF).
        await waitFor(() => seen().includes('ATTACHED'), 'the viewer to attach')
        viewer.write('hi\x1b[A\r')
        await waitFor(() => p.received().length >= 6, 'the viewer input')
        expect(p.received().toString('utf8')).toBe('hi\x1b[A\r')
      })

      it('attaching sizes the program to the viewer; resizing the viewer resizes the program', async () => {
        const p = await start()
        const { viewer } = await view(p.name, { cols: 50, rows: 10 })
        await waitFor(() => p.sizes().at(-1) === '50x10', 'the attach size')
        viewer.resize({ cols: 30, rows: 8 })
        await waitFor(() => p.sizes().at(-1) === '30x8', 'the resized size')
        expect(p.sizes()).toEqual(['40x6', '50x10', '30x8'])
      })

      // openViewer resolves once the viewer is attached; the first screen it gets may be empty.
      exact('an attach redraws: a viewer of an empty screen receives bytes', async () => {
        const p = await start()
        const { seen } = await view(p.name, { cols: 50, rows: 10 })
        expect(seen().length).toBeGreaterThan(0)
      })

      it('closing it leaves the session running', async () => {
        const p = await start()
        const { viewer } = await view(p.name, { cols: 50, rows: 10 })
        viewer.close()
        expect(await backend.isLive(p.name)).toBe(true)
        await backend.paste(p.name, 'still')
        expect(await receivedBefore(p, 0)).toBe('still')
      })

      gap('j.smallestSize')('two viewers both see the output; the program keeps the smaller size', async () => {
        const p = await start({ echoInput: true })
        const first = await view(p.name, { cols: 30, rows: 8 })
        await waitFor(() => p.sizes().at(-1) === '30x8', 'the first viewer size')
        const second = await view(p.name, { cols: 60, rows: 12 })
        await backend.paste(p.name, 'both')
        await waitFor(() => first.seen().includes('IN "both"'), 'the first viewer')
        await waitFor(() => second.seen().includes('IN "both"'), 'the second viewer')
        expect(p.sizes().at(-1)).toBe('30x8')
      })
    })
  })
}
