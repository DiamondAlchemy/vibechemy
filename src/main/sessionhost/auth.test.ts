import { expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { authenticateClient, HostHandshake } from './auth'
import { PROTOCOL_VERSION, challengeSchema } from '../../shared/sessionhost/protocol'

const identity = { protocol: PROTOCOL_VERSION, hostPid: 123, startedAt: 42 } as const
it('sends only a nonce hello and stops before client proof when the peer fails host proof', async () => {
  const exchange = vi.fn(async () => ({ ...identity, nonce: '1'.repeat(64), proof: '0'.repeat(64) }))
  await expect(authenticateClient('test-key', exchange)).rejects.toThrow(/host proof/i)
  expect(exchange.mock.calls).toEqual([
    [
      {
        op: 'hello',
        version: PROTOCOL_VERSION,
        folderIdentity: true,
        envFromFile: true,
        nonce: expect.stringMatching(/^[0-9a-f]{64}$/)
      }
    ]
  ])
})
function challengeFor(clientNonce: string): {
  host: HostHandshake
  challenge: ReturnType<typeof challengeSchema.parse>
} {
  const host = new HostHandshake('test-key', identity)
  const reply = host.accept({ op: 'hello', version: PROTOCOL_VERSION, nonce: clientNonce })
  if (!reply.ok) throw new Error(reply.error)
  return { host, challenge: challengeSchema.parse(reply.result) }
}

it('rejects invalid, wrong-role and different-session client proofs', () => {
  const clientNonce = '1'.repeat(64)
  const { challenge: earlier } = challengeFor(clientNonce)
  const transcript = [
    'mc-sessionhost',
    'client',
    identity.protocol,
    clientNonce,
    earlier.nonce,
    identity.hostPid,
    identity.startedAt
  ]
  const earlierProof = createHmac('sha256', 'test-key').update(JSON.stringify(transcript)).digest('hex')
  for (const kind of ['invalid', 'wrong-role', 'different-session']) {
    const { host, challenge } = challengeFor(clientNonce)
    expect(challenge.nonce).not.toBe(earlier.nonce)
    const proof = kind === 'invalid' ? '0'.repeat(64) : kind === 'wrong-role' ? challenge.proof : earlierProof
    expect(host.accept({ op: 'authenticate', proof })).toEqual({ ok: false, error: 'Invalid client proof' })
    expect(host.authenticated).toBe(false)
  }
})

it('rejects a genuine host challenge bound to a different client nonce', async () => {
  const { challenge } = challengeFor('2'.repeat(64))
  const exchange = vi.fn(async () => challenge)
  await expect(authenticateClient('test-key', exchange)).rejects.toThrow(/host proof/i)
  expect(exchange).toHaveBeenCalledOnce()
})

it('requires a separate client proof before accepting requests', () => {
  const host = new HostHandshake('test-key', identity)
  const challenge = host.accept({ op: 'hello', version: PROTOCOL_VERSION, nonce: '1'.repeat(64) })
  expect(host.authenticated).toBe(false)
  expect(challenge).toMatchObject({ ok: true, result: { proof: expect.any(String) } })
  expect(host.accept({ op: 'census', id: 1 })).toMatchObject({ ok: false })
})

it.each(['replaced', 'removed'])('rejects a host challenge whose signed folder ID was %s', async (change) => {
  const bound = { ...identity, folderId: 'a'.repeat(64) }
  const host = new HostHandshake('test-key', bound)
  const exchange = vi.fn(async (message: object) => {
    const reply = host.accept(message)
    if (!reply.ok) throw new Error(reply.error)
    if (!reply.result || typeof reply.result !== 'object' || !('nonce' in reply.result)) return reply.result
    const edited: Record<string, unknown> = { ...reply.result }
    if (change === 'removed') delete edited.folderId
    else edited.folderId = 'b'.repeat(64)
    return edited
  })
  await expect(authenticateClient('test-key', exchange)).rejects.toThrow(/host proof/i)
  expect(exchange).toHaveBeenCalledOnce()
})

it('rejects a file-environment capability added to an old host challenge', async () => {
  const host = new HostHandshake('test-key', identity)
  await expect(
    authenticateClient('test-key', async (message) => {
      const reply = host.accept(message)
      if (!reply.ok) throw new Error(reply.error)
      return { ...(reply.result as object), envFromFile: true }
    })
  ).rejects.toThrow(/host proof/i)
})

it('keeps both v3 proofs byte-compatible for a client that predates folder identity', () => {
  const clientNonce = '1'.repeat(64)
  const host = new HostHandshake('test-key', { ...identity, folderId: 'a'.repeat(64), envFromFile: true })
  const reply = host.accept({ op: 'hello', version: 3, nonce: clientNonce })
  if (!reply.ok) throw new Error(reply.error)
  const challenge = challengeSchema.parse(reply.result)
  const legacyProof = (role: string): string =>
    createHmac('sha256', 'test-key')
      .update(
        JSON.stringify(['mc-sessionhost', role, 3, clientNonce, challenge.nonce, identity.hostPid, identity.startedAt])
      )
      .digest('hex')
  expect(challenge.folderId).toBeUndefined()
  expect(challenge.envFromFile).toBeUndefined()
  expect(challenge.proof).toBe(legacyProof('host'))
  expect(host.accept({ op: 'authenticate', proof: legacyProof('client') })).toEqual({ ok: true, result: null })
})
