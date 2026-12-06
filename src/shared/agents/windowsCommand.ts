/**
 * Windows command lines for the Agents page. Pure, so the catalog stays data
 * and the main process picks one string per action for the machine it runs on.
 */
import { hasWindowsRoot } from '../launch/windowsPath'

/**
 * A plain argument word, as the catalog's sign-in and status lines use (login, auth, status).
 * It starts with a letter: unquoted in PowerShell, a word starting with a digit can be read as a
 * number (0x10, 1kb, 1e3) and reach the program rewritten.
 */
const PLAIN_WORD = /^[A-Za-z][A-Za-z0-9._-]*$/

export function isPlainWord(word: string): boolean {
  return PLAIN_WORD.test(word)
}

/**
 * The arguments of a catalog line such as `opencode auth login` for the program `bin`, so Windows
 * can run the resolved program directly with no shell. Null when the line does not start with
 * the program's own name or holds anything but plain words separated by single spaces.
 */
export function programArgs(line: string, bin: string): string[] | null {
  const words = line.split(' ')
  if (words[0] !== bin) return null
  const args = words.slice(1)
  return args.every(isPlainWord) ? args : null
}

/**
 * What a typed `& "<path>"` line must not hold:
 * - inside a PowerShell double-quoted string these end the string or expand: the double quote,
 *   the backtick (escape), the dollar sign (variables), and the typographic double quotes
 *   U+201C, U+201D and U+201E, which PowerShell treats as double quotes;
 * - `[`, `]`, `*` and `?`: the call operator reads the path as a wildcard, and with a matching
 *   sibling folder (`bin1` beside `bin[1]`) runs a DIFFERENT program in Windows PowerShell 5.1;
 * - `%`: a `.cmd` launched this way has `%NAME%` expanded, so nothing ran;
 *   refused for every program kind, one rule;
 * - control characters, C0 and C1 (U+0080 to U+009F): they would split or corrupt the line typed
 *   into the terminal;
 * - the forward slash: the finder only ever yields backslash paths, and only those were measured.
 * Measured working and therefore allowed: spaces, ``, `!`, `'`, `&`, `^`, `;`, `,`, `=`, `@`
 * and accented letters.
 */
// eslint-disable-next-line no-control-regex -- refusing control characters is the point
const POWERSHELL_UNSAFE = /["`$%[\]*?/\u201c\u201d\u201e\u0000-\u001f\u007f-\u009f]/

/**
 * The line typed into a PowerShell pane to run one program by its full path with the call
 * operator: `& "C:\Users\me\.local\bin\claude.exe" login`. It works for an `.exe` and for a
 * `.cmd`, never depends on PowerShell picking a blocked `.ps1`, and does not depend on the new
 * pane's PATH. Null (type nothing) for a path that could not be typed safely: one without a drive
 * root or a UNC server and share (device paths `\\?\` and `\\.\` included), a bare share root
 * (`\\server\share`, no program in it), one ending in a backslash, a space or a dot, or one
 * holding a character listed above.
 */
export function powershellCallLine(path: string, args: readonly string[]): string | null {
  if (!hasWindowsRoot(path) || POWERSHELL_UNSAFE.test(path) || /[\\. ]$/.test(path)) return null
  if (/^\\\\[^\\]+\\[^\\]+$/.test(path)) return null
  if (!args.every(isPlainWord)) return null
  return ['&', `"${path}"`, ...args].join(' ')
}
