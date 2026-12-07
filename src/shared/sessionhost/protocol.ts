import { z } from 'zod'
import { FileEnvError } from '../launch/envFromFile'

export { FileEnvError }

export const DEFAULT_SCROLLBACK = 10000
export const PROTOCOL_VERSION = 3
const digest = z.string().regex(/^[0-9a-f]{64}$/)
export const helloSchema = z.object({
  op: z.literal('hello'),
  nonce: digest,
  version: z.literal(PROTOCOL_VERSION),
  folderIdentity: z.literal(true).optional(),
  envFromFile: z.literal(true).optional()
})
export const hostInfoSchema = z
  .object({
    protocol: z.literal(PROTOCOL_VERSION),
    hostPid: z.int().positive(),
    startedAt: z.int().nonnegative(),
    publicationPending: z.literal(true).optional(),
    folderId: digest.optional(),
    envFromFile: z.literal(true).optional()
  })
  .readonly()
export type HostInfo = z.infer<typeof hostInfoSchema>
export const challengeSchema = hostInfoSchema.unwrap().extend({ nonce: digest, proof: digest })
export const clientProofSchema = z.object({ op: z.literal('authenticate'), proof: digest })
export const requestId = z.number().int().positive()
const named = { id: requestId, name: z.string().regex(/^[A-Za-z0-9_]+$/) }
const size = { cols: z.int().min(2).max(4096), rows: z.int().min(1).max(1024) }
const nativeString = z.string().refine((s) => !s.includes('\0'), 'NUL in launch string')
const launch = z.object({
  file: nativeString.min(1),
  args: z.array(nativeString),
  cwd: nativeString.default(''),
  env: z.record(nativeString, nativeString),
  envFromFile: z.record(nativeString, nativeString).optional(),
  unsetEnv: z.array(nativeString)
})
export type Launch = z.infer<typeof launch>

export const requestSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('cancelPublication'), id: requestId }),
  z.object({ op: z.literal('acknowledgePublication'), id: requestId }),
  z.object({ op: z.literal('census'), id: requestId }),
  z.object({ op: z.literal('describe'), ...named }),
  z.object({ op: z.literal('shutdown'), id: requestId }),
  z.object({ op: z.literal('create'), ...named, ...size, launch }),
  z.object({ op: z.literal('respawn'), ...named, launch }),
  z.object({ op: z.literal('capture'), ...named, history: z.int().nonnegative() }),
  z.object({ op: z.literal('paste'), ...named, text: z.string() }),
  z.object({ op: z.literal('key'), ...named, key: z.string() }),
  z.object({ op: z.literal('input'), ...named, base64: z.base64() }),
  z.object({ op: z.literal('resize'), ...named, ...size }),
  z
    .object({ op: z.literal('attach'), ...named, cols: size.cols.optional(), rows: size.rows.optional() })
    .refine(
      ({ cols, rows }) => (cols === undefined) === (rows === undefined),
      'Attach requires both dimensions or neither'
    ),
  z.object({ op: z.literal('release'), ...named }),
  z.object({ op: z.literal('kill'), ...named })
])

export type Request = z.infer<typeof requestSchema>
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never
export type Command = WithoutId<Request>
export interface SessionInfo {
  name: string
  serial: number
  pid: number | null
  dead: boolean
  // Present while removal is waiting for this program to exit.
  stopping?: true
  exitCode: number | null
  signal: number | null
  cols: number
  rows: number
  viewers: number
  createdAt: number
}
export type TerminalSize = Pick<SessionInfo, 'cols' | 'rows'>
export interface SessionDescription extends SessionInfo {
  launch: Launch
}
export interface RespawnInfo extends SessionInfo {
  // Present only if the previous program could not be confirmed gone. Its PID may never have been reported.
  lingeringPid?: number | null
}
// Viewers must not send terminal query replies back as input. The session host or ConPTY answers them.
export type ViewerEvent =
  | { event: 'snapshot'; data: string; cols: number; rows: number }
  | { event: 'data' | 'respawn'; data: string }
  | { event: 'resize'; cols: number; rows: number }
  | { event: 'exit'; exitCode: number | null; signal: number | null }
  | { event: 'overflow' }
export type Result =
  | z.infer<typeof challengeSchema>
  | HostInfo
  | SessionInfo
  | SessionInfo[]
  | SessionDescription
  | string
  | null
export type CommandResult<C extends Command> = C extends { op: 'census' }
  ? SessionInfo[]
  : C extends { op: 'respawn' }
    ? RespawnInfo
    : C extends { op: 'create' }
      ? SessionInfo
      : C extends { op: 'describe' }
        ? SessionDescription
        : C extends { op: 'capture' }
          ? string
          : null
export type Reply =
  | { id?: number; ok: true; result: Result }
  | { id?: number; ok: false; error: string; code?: FileEnvError['code'] }
