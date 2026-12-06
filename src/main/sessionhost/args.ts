import { DEFAULT_SCROLLBACK } from '../../shared/sessionhost/protocol'
export interface HostArgs {
  socket: string
  scrollback: number
  tokenFile: string
  exitWhenEmpty: boolean
  publicationMs?: number
  log?: string
}
export function parseArgs(argv: string[]): HostArgs {
  const paths = new Map<string, string>()
  let exitWhenEmpty = false
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === '--exit-when-empty' && !exitWhenEmpty) {
      exitWhenEmpty = true
      continue
    }
    if (!['--socket', '--token-file', '--log', '--scrollback', '--publication-ms'].includes(flag) || paths.has(flag))
      throw new Error('Unknown or repeated option: ' + flag)
    const value = argv[++i]
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + flag)
    paths.set(flag, value)
  }
  const socket = paths.get('--socket'),
    tokenFile = paths.get('--token-file')
  if (!socket || !tokenFile) throw new Error('--socket and --token-file are required')
  const value = paths.get('--scrollback')
  const scrollback = value === undefined ? DEFAULT_SCROLLBACK : Number(value)
  if (value !== undefined && (!/^\d+$/.test(value) || scrollback > 100_000))
    throw new Error('--scrollback must be a whole number from 0 to 100000')
  const rawLease = paths.get('--publication-ms')
  const publicationMs = rawLease === undefined ? undefined : Number(rawLease)
  if (
    publicationMs !== undefined &&
    (!Number.isSafeInteger(publicationMs) || publicationMs < 1 || publicationMs > 2147483647)
  )
    throw new Error('Expected a positive publication lease')
  return { socket, tokenFile, exitWhenEmpty, scrollback, log: paths.get('--log'), publicationMs }
}
