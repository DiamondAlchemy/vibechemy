/**
 * The launcher rule that needs no filesystem: which characters the path or an argument
 * of a `.cmd` or `.bat` launcher must not hold, the path's root, the length of the line, and the
 * sentence a refusal gives. Pure and Node-free, and the ONE copy: the session host checks it before
 * it starts a launcher (src/main/sessionhost/launch.ts, launcherCommand, which adds only the
 * interpreter), and the app's launch conversion (hostLaunch.ts) refuses an explicitly named
 * launcher through the same function before the launch is sent to the host, so the two cannot
 * disagree.
 */
import { hasWindowsRoot } from './windowsPath'

/**
 * What a launcher's path or argument must not hold. Refused, never escaped. cmd.exe reads the line
 * twice, once for `/c` and once when the launcher expands `%*`, and Cursor's launcher runs with
 * delayed expansion on.
 * - `%` expands even inside double quotes, and `!` does too under delayed expansion.
 * - A double quote arrived intact in that measurement, but it flips cmd.exe's idea of whether it is
 *   inside quotes: an `&`, `|`, `<` or `>` after it on the same line becomes a command separator or
 *   a redirection again (the measured argument had none after the quote).
 * - A caret also arrived intact, but delayed expansion removes it when a `!` is on the same line,
 *   and CALL doubles it, so a launcher that calls another launcher passes it on changed.
 * - A line break ends the command, and any other control character can corrupt the line.
 * Correct this list only by measurement (the manual launcherQuoting test on a real Windows machine;
 * design record, "Launcher scripts").
 */
const LAUNCHER_REFUSED: ReadonlyArray<readonly [RegExp, string]> = [
  [/"/, 'a double quote (")'],
  [/%/, 'a percent sign (%)'],
  [/!/, 'an exclamation mark (!)'],
  [/\^/, 'a caret (^)'],
  [/[\r\n]/, 'a line break'],
  // eslint-disable-next-line no-control-regex -- refusing control characters is the point
  [/[\u0000-\u001f\u007f-\u009f]/, 'a control character']
]

/** The class of the first refused character in `text`, in words, or null. Never the text itself. */
export function launcherRefusedCharacter(text: string): string | null {
  return LAUNCHER_REFUSED.find(([pattern]) => pattern.test(text))?.[1] ?? null
}

/**
 * The longest text after `/c`, its outer quotes included, that a launcher is started with. cmd.exe
 * reads at most 8,191 characters a line, and the launcher's own line must still fit after it
 * expands `%*` into its program's path and these arguments.
 */
export const LAUNCHER_LINE_LIMIT = 7_000

/** Include the outer quotes that the Windows shell receives after /c. */
export function launcherLineTooLong(line: string): boolean {
  return line.length + 2 > LAUNCHER_LINE_LIMIT
}

// node-pty supplies argv[0] from the resolved executable when passed a command-line string.
export function windowsArguments(args: readonly string[]): string {
  return args
    .map((arg) => {
      let quoted = '"'
      let slashes = 0
      for (const ch of arg) {
        if (ch === '\\') {
          slashes++
          continue
        }
        if (ch === '"') quoted += '\\'.repeat(2 * slashes + 1) + '"'
        else quoted += '\\'.repeat(slashes) + ch
        slashes = 0
      }
      return quoted + '\\'.repeat(2 * slashes) + '"'
    })
    .join(' ')
}

/**
 * The text after `/c`, without its outer quotes: the launcher's path in double quotes, then its
 * arguments quoted by the host's one rule (windowsArguments, so an argument ending in a backslash
 * arrives whole). It checks nothing. Exported for the manual quoting measurement.
 */
export function launcherLine(path: string, args: readonly string[]): string {
  return args.length ? `"${path}" ${windowsArguments(args)}` : `"${path}"`
}

/** The reason clauses a refusal gives; findLauncherRefusal matches exactly these. */
const classReason = (part: string, words: string): string =>
  `${part} holds ${words}, which cmd.exe would read differently`
const AMPERSAND_REASON =
  'its path holds an ampersand (&), and a launcher that reads its own folder unquoted (as npm writes them) would run the rest of the path as a command'
const ROOT_REASON = 'its path does not start with a drive letter or a network share'
const LENGTH_REASON = `the command line is too long for a launcher (more than ${LAUNCHER_LINE_LIMIT} characters after /c)`
/** The host's refusal when it has no usable cmd.exe (launch.ts, commandInterpreter). */
export const NO_INTERPRETER_REASON = 'there is no usable command interpreter (ComSpec or SystemRoot naming cmd.exe)'

/** A device path prefix (`\\?\`, `\\.\`, with either slash): never a path the host starts. */
const DEVICE_PREFIX = /^[\\/]{2}[?.][\\/]/

/**
 * Every launcher check that needs no filesystem, in one order: a refused character in the path, an
 * ampersand in the path (the path only; inside quotes in an argument it arrives intact), the path's
 * root, a refused character in an argument, then the line's length. Returns which part and why
 * (never the text), or null.
 *
 * `resolved` is true for the path the host is about to start (resolveExecutable's answer): it must
 * have a full root, and the line's length is known. The app passes true only for a launch that
 * already names a full path; a relative or bare name is resolved later by the host, so for it only a
 * device prefix is refused and the length is left to the host.
 *
 * The ampersand: npm's launchers read their own folder with `SET dp0=%~dp0`, unquoted, so an `&` in
 * it ends that line and cmd.exe runs the rest of the folder name as a command.
 */
export function launcherStaticRefusal(
  path: string,
  args: readonly string[],
  resolved: boolean
): { field: 'file' | 'args'; reason: string } | null {
  const inPath = launcherRefusedCharacter(path)
  if (inPath) return { field: 'file', reason: classReason('its path', inPath) }
  if (path.includes('&')) return { field: 'file', reason: AMPERSAND_REASON }
  if (resolved ? !hasWindowsRoot(path) : DEVICE_PREFIX.test(path)) return { field: 'file', reason: ROOT_REASON }
  for (let i = 0; i < args.length; i++) {
    const found = launcherRefusedCharacter(args[i])
    if (found) return { field: 'args', reason: classReason(`argument ${i + 1}`, found) }
  }
  if (resolved && launcherLineTooLong(launcherLine(path, args))) return { field: 'args', reason: LENGTH_REASON }
  return null
}

/**
 * The whole sentence a refused launcher start reports, `Cannot start the .cmd launcher: <reason>`.
 * The extension is read from the name's last part after any trailing separator, so a launcher named
 * only `.cmd` still says `.cmd`; a name with neither extension says `the launcher`.
 */
export function launcherRefusalMessage(path: string, reason: string): string {
  const last =
    path
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .pop() ?? ''
  const extension = /\.(cmd|bat)$/i.exec(last)?.[0].toLowerCase()
  return `Cannot start the ${extension ? extension + ' ' : ''}launcher: ${reason}`
}

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const CLASS_WORDS = LAUNCHER_REFUSED.map(([, words]) => escape(words)).join('|')
const CLAUSES = [
  `its path holds (?:${CLASS_WORDS}), which cmd\\.exe would read differently`,
  `argument \\d+ holds (?:${CLASS_WORDS}), which cmd\\.exe would read differently`,
  ...[AMPERSAND_REASON, ROOT_REASON, LENGTH_REASON, NO_INTERPRETER_REASON].map(escape)
].join('|')
/**
 * The host's sentence, only at the start of an error message: after an optional `Error: ` (or
 * `LauncherRefusal: `, String() of the host's own error class for an in-process caller) and the
 * app's `Unsupported host launch: ` prefix, with `.cmd` or `.bat`, one of the clauses above, and then
 * the end of the text, the `; ` that joins the app's next blocker, or a line break (a program's
 * startup output may follow; it is never searched).
 */
const REFUSAL = new RegExp(
  `^(?:(?:Error|LauncherRefusal): )?(?:Unsupported host launch: )?(Cannot start the \\.(?:cmd|bat) launcher: (?:${CLAUSES}))(?=$|; |\\r?\\n)`
)

/** The host's refusal sentence when an error message starts with it; or null. */
export function findLauncherRefusal(text: string): string | null {
  return REFUSAL.exec(text)?.[1] ?? null
}
