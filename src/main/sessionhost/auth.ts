import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  PROTOCOL_VERSION,
  helloSchema,
  challengeSchema,
  clientProofSchema,
  hostInfoSchema,
  type HostInfo,
  type Reply
} from '../../shared/sessionhost/protocol'

const nonce = (): string => randomBytes(32).toString('hex')
function proof(role: 'host' | 'client', token: string, clientNonce: string, hostNonce: string, info: HostInfo): string {
  // Fixed field order and role separation bind both proofs to this exchange and host identity.
  const transcript = JSON.stringify([
    'mc-sessionhost',
    role,
    info.protocol,
    clientNonce,
    hostNonce,
    info.hostPid,
    info.startedAt,
    ...(info.publicationPending ? ['publicationPending'] : []),
    ...(info.folderId ? ['folderId', info.folderId] : []),
    ...(info.envFromFile ? ['envFromFile'] : [])
  ])
  return createHmac('sha256', token).update(transcript).digest('hex')
}
// Both operands have already been checked as exactly 32 bytes of hex.
function matches(expected: string, received: string): boolean {
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(received, 'hex'))
}
export class HostHandshake {
  private expected?: string
  authenticated = false
  constructor(
    private token: string,
    private info: HostInfo
  ) {}
  accept(message: unknown): Reply {
    if (this.expected === undefined) {
      const hello = helloSchema.safeParse(message)
      if (!hello.success) return { ok: false, error: 'Invalid hello or protocol version' }
      // Previous v3 clients only know the original transcript. Negotiate the extension in hello.
      const { folderId, envFromFile, ...base } = this.info
      const info: HostInfo = {
        ...base,
        ...(hello.data.folderIdentity && folderId && { folderId }),
        ...(hello.data.envFromFile && envFromFile && { envFromFile })
      }
      const hostNonce = nonce()
      this.expected = proof('client', this.token, hello.data.nonce, hostNonce, info)
      return {
        ok: true,
        result: {
          ...info,
          nonce: hostNonce,
          proof: proof('host', this.token, hello.data.nonce, hostNonce, info)
        }
      }
    }
    const answer = clientProofSchema.safeParse(message)
    if (!answer.success || !matches(this.expected, answer.data.proof))
      return { ok: false, error: 'Invalid client proof' }
    this.authenticated = true
    this.expected = undefined
    return { ok: true, result: null }
  }
}

export async function authenticateClient(
  token: string,
  exchange: (line: object) => Promise<unknown>
): Promise<HostInfo> {
  const clientNonce = nonce()
  const reply = await exchange({
    op: 'hello',
    version: PROTOCOL_VERSION,
    nonce: clientNonce,
    folderIdentity: true,
    envFromFile: true
  })
  const challenge = challengeSchema.safeParse(reply)
  if (!challenge.success) throw new Error('Invalid host proof in hello reply')
  const info = hostInfoSchema.parse(challenge.data)
  const hostNonce = challenge.data.nonce
  if (!matches(proof('host', token, clientNonce, hostNonce, info), challenge.data.proof))
    throw new Error('Invalid host proof for token')
  const ack = await exchange({ op: 'authenticate', proof: proof('client', token, clientNonce, hostNonce, info) })
  if (ack !== null) throw new Error('Invalid authentication acknowledgement')
  return info
}
