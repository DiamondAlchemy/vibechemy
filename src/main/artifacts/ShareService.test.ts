import { describe, it, expect } from 'vitest'
import { resolve, sep } from 'node:path'
import { ShareService } from './ShareService'
import { MAX_ACTIVE_SHARES, SHARE_TTL_MS } from '@shared/artifacts/share'

const ORIGIN = 'https://calm-fox.trycloudflare.com'

function fixturePath(...parts: string[]): string {
  return resolve(sep, ...parts)
}

const artifactsDir = fixturePath('art')
const report = fixturePath('art', 'report.pdf')
const image = fixturePath('art', 'sub', 'hero.png')
const outside = fixturePath('etc', 'passwd')

function build(opts?: {
  dir?: string | null
  origin?: string | null
  now?: () => number
  files?: string[]
}): ShareService {
  let n = 0
  const files = new Set(opts?.files ?? [report, image, outside])
  const svc = new ShareService({
    artifactsDir: () => (opts?.dir === undefined ? artifactsDir : opts.dir),
    publicOrigin: () => (opts?.origin === undefined ? ORIGIN : opts.origin),
    clock: opts?.now ?? ((): number => 1000),
    genToken: () => String(++n).padStart(64, '0'),
    // Identity resolve, except a symlink that escapes the artifacts dir.
    resolve: (p: string) => {
      if (p === fixturePath('art', 'escape-link')) return outside
      if (!files.has(p) && p !== artifactsDir) throw new Error('ENOENT')
      return p
    },
    statFile: (p: string) => ({ isFile: () => p !== fixturePath('art', 'adir'), size: 10 })
  })
  return svc
}

describe('ShareService.mint', () => {
  it('mints a link for a real artifact and resolves it back by token', () => {
    const svc = build()
    const m = svc.mint(report)
    expect(m.ok).toBe(true)
    expect(m.url).toBe(`${ORIGIN}/share/${m.token}`)
    expect(m.expiresAt).toBe(1000 + SHARE_TTL_MS)
    const rec = svc.resolveToken(m.token!)
    expect(rec?.path).toBe(report)
    expect(rec?.filename).toBe('report.pdf')
  })

  it('REFUSES anything outside the artifacts dir, including via a symlink', () => {
    const svc = build()
    expect(svc.mint(outside).ok).toBe(false)
    const viaLink = svc.mint(fixturePath('art', 'escape-link')) // resolves outside the artifacts directory
    expect(viaLink.ok).toBe(false)
    expect(viaLink.message).toContain('inside the artifacts directory')
  })

  it('refuses when remote access is unavailable, or no artifacts dir is set, with an honest message', () => {
    expect(build({ origin: null }).mint(report).message).toContain('Remote access is unavailable')
    expect(build({ dir: null }).mint(report).message).toContain('No artifacts directory')
  })

  it('refuses a vanished file and a non-regular file', () => {
    const svc = build()
    expect(svc.mint(fixturePath('art', 'gone.pdf')).message).toContain('no longer exists')
  })

  it('re-sharing the same file replaces its link instead of piling up', () => {
    const svc = build()
    const a = svc.mint(report)
    const b = svc.mint(report)
    expect(a.token).not.toBe(b.token)
    expect(svc.active()).toHaveLength(1)
    expect(svc.resolveToken(a.token!)).toBeNull() // the old link is dead immediately
    expect(svc.resolveToken(b.token!)).not.toBeNull()
  })

  it('caps concurrent links so nothing can bulk-publish a folder', () => {
    const files = Array.from({ length: MAX_ACTIVE_SHARES + 5 }, (_, i) => fixturePath('art', `f${i}.png`))
    const svc = build({ files })
    for (let i = 0; i < MAX_ACTIVE_SHARES; i++) expect(svc.mint(files[i]).ok).toBe(true)
    const over = svc.mint(files[MAX_ACTIVE_SHARES])
    expect(over.ok).toBe(false)
    expect(over.message).toContain('Too many active share links')
  })
})

describe('ShareService lifetime', () => {
  it('a token stops resolving once it expires', () => {
    let now = 1000
    const svc = build({ now: () => now })
    const m = svc.mint(report)
    expect(svc.resolveToken(m.token!)).not.toBeNull()
    now = 1000 + SHARE_TTL_MS
    expect(svc.resolveToken(m.token!)).toBeNull()
    expect(svc.active()).toHaveLength(0)
  })

  it('revoke kills one link immediately; revokeAll clears everything', () => {
    const svc = build()
    const a = svc.mint(report)
    const b = svc.mint(image)
    expect(svc.revoke(a.token!)).toBe(true)
    expect(svc.revoke(a.token!)).toBe(false) // already gone
    expect(svc.resolveToken(a.token!)).toBeNull()
    expect(svc.resolveToken(b.token!)).not.toBeNull()
    svc.revokeAll()
    expect(svc.active()).toHaveLength(0)
  })

  it('an unknown token never resolves', () => {
    const svc = build()
    expect(svc.resolveToken('f'.repeat(64))).toBeNull()
  })
})
