/**
 * MANUAL, READ-ONLY measurement of the launcher quoting rule on a real Windows machine.
 * Skipped everywhere else, and on Windows unless MC_LAUNCHER_QUOTING=1. Run from the repository root in PowerShell using a scratch folder:
 *
 *   $env:TEMP = $env:TMP = 'C:\work\vibechemy-tests\tmp-quoting'; mkdir $env:TEMP -Force | Out-Null
 *   $env:MC_LAUNCHER_QUOTING = '1'
 *   node node_modules\vitest\vitest.mjs run src/main/sessionhost/launcherQuoting.windows.manual.test.ts
 *
 * ARGUMENT ROWS. For each printable ASCII punctuation character, a space, two non-ASCII letters, a
 * trailing backslash and an empty argument, it runs a real `.cmd` that forwards `%*` to Node, which
 * writes what it received as JSON to a file, in both expansion modes (plain, and `setlocal
 * enabledelayedexpansion` as Cursor's launcher has). The line is built by the session host's own
 * rule (launcherLine, the text launcherCommand passes after `/c`) WITHOUT its refusal, so refused
 * characters are measured too, and the host column says what launcherCommand itself answers. Each
 * case sends `A<c>OS<c>B` (which also catches %OS% and !OS! expansion), `<c>` alone, and `end`
 * (which catches a re-split). Extra rows: a caret with an exclamation mark on the same line, a caret
 * through a launcher that CALLs the measured one, and a line of exactly LAUNCHER_LINE_LIMIT
 * characters after `/c`. It fails only if a row the host ALLOWS arrived changed: such a character
 * must join the refused list.
 *
 * PATH ROWS. The launcher sits in a folder named `p<c>q`, for a space,
 * each punctuation character the host allows in an argument and one non-ASCII letter, in two
 * shapes: this repo's test launcher (`"<node>" "<program>" %*`) and the shape npm's cmd-shim 8.0.0
 * writes for a Node program (`SET dp0=%~dp0` unquoted, then `"%_prog%"  "%dp0%\<program>" %*`).
 * The table says, per shape, whether the arguments arrived intact and which program ran. These rows
 * never fail the test. The host column is launcherCommand's own answer: an ampersand is refused in a launcher's path (the npm shape ran nothing). A folder
 * Windows cannot make is printed as skipped.
 *
 * It starts no pane and writes only in its own temp folder (the vitest harness also makes and
 * removes one mct-* folder under TEMP). A `&` in a folder name makes the npm shape run the rest of
 * the name (`q\`) as a command, which finds nothing to run.
 */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { launcherRefusedCharacter } from '../../shared/launch/windowsLauncher'
import { commandInterpreter, filesystem, LAUNCHER_LINE_LIMIT, launcherCommand, launcherLine } from './launch'

const run = promisify(execFile)
const PUNCTUATION = [...'!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~']

/** What the program received: the script Node ran and its arguments. */
interface Received {
  script: string
  args: string[]
}
const PRINTER =
  "import { writeFileSync } from 'node:fs'\n" +
  'writeFileSync(process.env.MC_ARGV_FILE, JSON.stringify({ script: process.argv[1], args: process.argv.slice(2) }))\n'

/** npm cmd-shim 8.0.0's launcher for a Node program, as it writes it (READ in its lib/index.js). */
const NPM_SHIM =
  '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\n' +
  'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n' +
  '  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\n' +
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\printer.mjs" %*\r\n'

interface Case {
  label: string
  /** The arguments, given the launcher's own path (the line-limit row depends on it). */
  args: (launcher: string) => string[]
  /** Through a launcher that CALLs the measured one, as a launcher that calls another launcher does. */
  viaCall?: boolean
}
const fixed = (args: string[]) => (): string[] => args
const CASES: Case[] = [
  ...PUNCTUATION.map((c) => ({ label: c, args: fixed([`A${c}OS${c}B`, c, 'end']) })),
  { label: 'space', args: fixed(['A OS B', ' ', 'end']) },
  { label: 'e-acute', args: fixed(['A\u00e9OS\u00e9B', '\u00e9', 'end']) },
  { label: 'cjk', args: fixed(['A\u6f22OS\u6f22B', '\u6f22', 'end']) },
  { label: 'trailing \\', args: fixed(['tail with space\\', 'tail\\\\', 'end']) },
  { label: 'empty', args: fixed(['', 'end']) },
  // Why a caret stays refused although it arrives intact alone.
  { label: '^ with !', args: fixed(['A^B!C', 'x!y^z', 'end']) },
  { label: '^ via CALL', args: fixed(['A^B', '^', 'end']), viaCall: true },
  // The longest line the host starts: `""<launcher>" "<x...>""`.
  { label: `${LAUNCHER_LINE_LIMIT} long`, args: (launcher) => ['x'.repeat(LAUNCHER_LINE_LIMIT - launcher.length - 7)] }
]

/** The lines of a failed run's message that say why (cmd.exe's or Node's own words), never its command line. */
function tellingLines(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('Command failed'))
  const telling = lines.filter((line) => /not recognized|cannot find|error|denied|too long/i.test(line))
  return (telling.length > 0 ? telling.slice(0, 2) : lines.slice(-1)).join(' / ')
}

/** At most `n` characters of `text`, for one table cell. */
const cell = (text: string, n: number): string => (text.length > n ? text.slice(0, n - 3) + '...' : text)

describe.runIf(process.platform === 'win32' && process.env.MC_LAUNCHER_QUOTING === '1')(
  'launcher quoting on this Windows machine (manual, read-only)',
  () => {
    it('prints, per character, whether it reaches the program intact through a .cmd', async () => {
      const shell = commandInterpreter(process.env, filesystem)
      if (!shell) throw new Error('No command interpreter: ComSpec and SystemRoot are both unusable')
      const dir = mkdtempSync(join(tmpdir(), 'mclq-'))
      try {
        // The same guard as the console test: the launchers below name these paths literally.
        if (/["%!^&]/.test(dir + process.execPath))
          throw new Error('This test needs a temp folder and node path without " % ! ^ &')
        const printer = join(dir, 'printer.mjs')
        const out = join(dir, 'argv.json')
        writeFileSync(printer, PRINTER)
        const modes = [
          { label: 'plain', head: '@echo off' },
          { label: 'delayed', head: '@echo off\r\nsetlocal enabledelayedexpansion' }
        ].map((m) => {
          const file = join(dir, `${m.label}.cmd`)
          writeFileSync(file, `${m.head}\r\n"${process.execPath}" "${printer}" %*\r\n`)
          const caller = join(dir, `call-${m.label}.cmd`)
          writeFileSync(caller, `${m.head}\r\ncall "${file}" %*\r\n`)
          return { ...m, file, caller }
        })
        // `node` in the npm shape resolves on the PATH: make it this Node.
        const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
        const env = {
          ...process.env,
          [pathKey]: `${dirname(process.execPath)};${process.env[pathKey] ?? ''}`,
          MC_ARGV_FILE: out
        }

        /** What arrived, or why nothing did. */
        const arrive = async (file: string, args: string[]): Promise<Received | string> => {
          rmSync(out, { force: true })
          try {
            await run(shell, ['/d', '/s', '/c', `"${launcherLine(file, args)}"`], {
              windowsVerbatimArguments: true,
              windowsHide: true,
              timeout: 10_000,
              cwd: dir, // so even a mis-parsed redirection could only write into this temp folder
              env
            })
          } catch (error) {
            if (!existsSync(out)) return `nothing ran (${cell(tellingLines((error as Error).message), 90)})`
          }
          return existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as Received) : 'nothing ran'
        }
        /** The host's own answer for this launcher and these arguments. */
        const hostSays = (file: string, args: string[]): string => {
          try {
            launcherCommand(file, args, shell)
            return 'allowed'
          } catch {
            return 'refused'
          }
        }

        const rows: string[] = []
        const allowedChanged: string[] = []
        const refusedConfirmed: string[] = []
        const refusedIntact: string[] = []
        for (const c of CASES) {
          const results: string[] = []
          let intactEverywhere = true
          let host = 'allowed'
          for (const mode of modes) {
            const file = c.viaCall ? mode.caller : mode.file
            const args = c.args(file)
            if (hostSays(file, args) === 'refused') host = 'refused'
            const got = await arrive(file, args)
            const intact = typeof got !== 'string' && JSON.stringify(got.args) === JSON.stringify(args)
            intactEverywhere &&= intact
            const shown = typeof got === 'string' ? got : JSON.stringify(got.args)
            results.push(`${mode.label}=${intact ? 'intact' : 'CHANGED ' + cell(shown, 70)}`)
          }
          if (host === 'allowed' && !intactEverywhere) allowedChanged.push(c.label)
          if (host === 'refused' && !intactEverywhere) refusedConfirmed.push(c.label)
          if (host === 'refused' && intactEverywhere) refusedIntact.push(c.label)
          rows.push(
            [
              c.label.padEnd(10),
              host.padEnd(7),
              cell(`quoted as ${launcherLine('x.cmd', c.args(modes[0].file)).slice(8)}`, 40).padEnd(40),
              ...results
            ].join(' | ')
          )
        }

        // PATH ROWS: the launcher in a folder whose name holds the character.
        const pathRows: string[] = []
        const pathChanged: string[] = []
        const pathSkipped: string[] = []
        const pathArgs = ['A B', 'end']
        const pathChars = [' ', ...PUNCTUATION.filter((c) => launcherRefusedCharacter(c) === null), '\u00e9']
        for (const c of pathChars) {
          const label = c === ' ' ? 'space' : c === '\u00e9' ? 'e-acute' : c
          if (c === '\\' || c === '/') {
            pathSkipped.push(label)
            pathRows.push(`${label.padEnd(10)} | skipped: a path separator, not a character of a name`)
            continue
          }
          const place = join(dir, `p${c}q`)
          try {
            mkdirSync(place)
            writeFileSync(join(place, 'yours.cmd'), `@echo off\r\n"${process.execPath}" "${printer}" %*\r\n`)
            writeFileSync(join(place, 'npm.cmd'), NPM_SHIM)
            copyFileSync(printer, join(place, 'printer.mjs'))
          } catch (error) {
            pathSkipped.push(label)
            pathRows.push(
              `${label.padEnd(10)} | skipped: the folder cannot be made (${(error as NodeJS.ErrnoException).code})`
            )
            continue
          }
          const cells: string[] = []
          let host = 'allowed'
          let intactBoth = true
          for (const shape of [
            { label: 'yours', file: join(place, 'yours.cmd'), program: printer },
            { label: 'npm shape', file: join(place, 'npm.cmd'), program: join(place, 'printer.mjs') }
          ]) {
            if (hostSays(shape.file, pathArgs) === 'refused') host = 'refused'
            const got = await arrive(shape.file, pathArgs)
            const ran = typeof got === 'string' ? got : `ran ${got.script}`
            const rightProgram =
              typeof got !== 'string' &&
              win32.resolve(got.script).toLowerCase() === win32.resolve(shape.program).toLowerCase()
            const intact =
              rightProgram && typeof got !== 'string' && JSON.stringify(got.args) === JSON.stringify(pathArgs)
            intactBoth &&= intact
            cells.push(
              `${shape.label}=${intact ? 'intact' : `CHANGED ${typeof got === 'string' ? got : `${cell(JSON.stringify(got.args), 40)}, ${cell(ran, 80)}`}`}`
            )
          }
          if (!intactBoth) pathChanged.push(label)
          pathRows.push([label.padEnd(10), host.padEnd(7), ...cells].join(' | '))
        }

        console.log(
          [
            `LAUNCHER QUOTING (read-only; interpreter ${shell}; node ${process.execPath})`,
            'ARGUMENT ROWS',
            'char       | host    | quoted as (after the launcher path)      | plain | delayed',
            ...rows,
            `ALLOWED BUT CHANGED (must join the refused list): ${allowedChanged.join(' ') || 'none'}`,
            `REFUSED AND CHANGED (refusal confirmed): ${refusedConfirmed.join(' ') || 'none'}`,
            `REFUSED BUT INTACT IN BOTH MODES: ${refusedIntact.join(' ') || 'none'}`,
            '',
            `PATH ROWS (the launcher in a folder named p<c>q, arguments ${JSON.stringify(pathArgs)}; host = launcherCommand's own answer, & refused in a path since this table)`,
            'char       | host    | yours ("<node>" "<program>" %*) | npm shape (SET dp0=%~dp0, "%dp0%\\..." %*)',
            ...pathRows,
            `PATH ROWS CHANGED: ${pathChanged.join(' ') || 'none'}`,
            `PATH ROWS SKIPPED: ${pathSkipped.join(' ') || 'none'}`
          ].join('\n')
        )
        expect(allowedChanged).toEqual([])
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      }
    }, 300_000)
  }
)
