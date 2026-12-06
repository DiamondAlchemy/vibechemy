import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeIdentityService } from '../sessions/ClaudeIdentityService'
import { refreshClaudeIdentity } from './claudeProfileConfig'
const roots: string[] = []
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })))
function config(): string {
  const r = mkdtempSync(join(tmpdir(), 'mc-identity-refresh-'))
  roots.push(r)
  return join(r, '.claude.json')
}
it.each([
  ['{"profileFetchedAt":123, "emailAddress":"a"}', '{ "emailAddress":"a"}'],
  ['{"emailAddress":"a", "profileFetchedAt":123}', '{"emailAddress":"a"}'],
  ['{"profileFetchedAt":123}', '{}']
])('deletes only the identity fetch stamp with all other bytes preserved: %s', async (account, expected) => {
  const file = config()
  const wrap = (s: string): string =>
    '{ "keep" : [1, {"profileFetchedAt":2}], "oauthAccount": ' + s + ', "tail": 1e2 }\n'
  writeFileSync(file, wrap(account))
  await refreshClaudeIdentity(file)
  expect(readFileSync(file, 'utf8')).toBe(wrap(expected))
  expect(existsSync(file + '.lock')).toBe(false)
})
it('honors a held CLI lock and never writes unlocked', async () => {
  const file = config()
  const raw = '{"oauthAccount":{"profileFetchedAt":1,"emailAddress":"a"}}'
  writeFileSync(file, raw)
  mkdirSync(file + '.lock')
  await expect(refreshClaudeIdentity(file, { lockTimeoutMs: 20 })).rejects.toThrow(/Another Claude process/)
  expect(readFileSync(file, 'utf8')).toBe(raw)
})
it('reclaims only the existing seam’s stale empty lock', async () => {
  const file = config()
  writeFileSync(file, '{"oauthAccount":{"profileFetchedAt":1,"emailAddress":"a"}}')
  mkdirSync(file + '.lock')
  const old = new Date(Date.now() - 60000)
  utimesSync(file + '.lock', old, old)
  await refreshClaudeIdentity(file, { warn: () => {} })
  expect(JSON.parse(readFileSync(file, 'utf8')).oauthAccount).toEqual({ emailAddress: 'a' })
})

it('marks stale email until a fetch newer than the launch request and tracks correction provenance', async () => {
  const file = config()
  writeFileSync(
    file,
    JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.com', profileFetchedAt: Date.now() } })
  )
  const identities = new ClaudeIdentityService(() => file)
  const at = await identities.refresh('p1')
  expect(identities.current('p1', at)).toMatchObject({
    email: 'stale@example.com',
    verifying: true,
    refreshPending: true
  })
  writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'real@example.com', profileFetchedAt: at + 1 } }))
  expect(identities.current('p1', at)).toMatchObject({
    email: 'real@example.com',
    verifying: false,
    correctionFrom: 'stale@example.com'
  })
})

it('bounds launch refresh lock waits and reports unverified until a later successful fetch', async () => {
  const file = config()
  writeFileSync(
    file,
    JSON.stringify({ oauthAccount: { emailAddress: 'stale@example.com', profileFetchedAt: Date.now() } })
  )
  mkdirSync(file + '.lock')
  const service = new ClaudeIdentityService(() => file)
  const start = Date.now()
  await expect(service.refresh('p1')).rejects.toThrow('Another Claude process')
  expect(Date.now() - start).toBeLessThan(750)
  expect(service.current('p1')).toMatchObject({ email: 'stale@example.com', verifying: false, unverified: true })
  rmSync(file + '.lock', { recursive: true })
  const at = await service.refresh('p1')
  expect(service.current('p1', at)).toMatchObject({ verifying: true, unverified: false })
  writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'true@example.com', profileFetchedAt: at + 1 } }))
  expect(service.current('p1')).toMatchObject({ email: 'true@example.com', verifying: false, unverified: false })
}, 10000)

it('keeps email visible and polls only a post-request launch, timing out after 30 seconds', async () => {
  const file = config()
  let now = Date.now()
  writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'known@example.com', profileFetchedAt: 1 } }))
  const service = new ClaudeIdentityService(
    () => file,
    () => now
  )
  const at = await service.refresh('p1')
  now = at
  expect(service.current('p1', at - 1)).toMatchObject({
    email: 'known@example.com',
    refreshPending: true,
    verifying: false,
    unverified: false
  })
  expect(service.current('p1', at)).toMatchObject({
    email: 'known@example.com',
    refreshPending: true,
    verifying: true,
    unverified: false
  })
  now = at + 30001
  expect(service.current('p1', at)).toMatchObject({
    email: 'known@example.com',
    refreshPending: false,
    verifying: false,
    unverified: true
  })
  writeFileSync(
    file,
    JSON.stringify({ oauthAccount: { emailAddress: 'fresh@example.com', profileFetchedAt: now + 1 } })
  )
  expect(service.current('p1', at)).toMatchObject({
    email: 'fresh@example.com',
    refreshPending: false,
    verifying: false,
    unverified: false
  })
})

it('marks an unreadable last-known email unverified instead of presenting it as freshly verified', async () => {
  const file = config()
  writeFileSync(file, JSON.stringify({ oauthAccount: { emailAddress: 'known@example.com', profileFetchedAt: 1 } }))
  const service = new ClaudeIdentityService(() => file)
  expect(service.current('p1').email).toBe('known@example.com')
  writeFileSync(file, 'broken')
  expect(service.current('p1')).toMatchObject({ email: 'known@example.com', unverified: true, verifying: false })
})
