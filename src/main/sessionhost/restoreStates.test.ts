import { launchCheckingRefusals as findOrStartHost } from './fixtures/refusedRecordTarget'
// Crash states of the explicit switch. The real launcher reads and mutates these
// files under its normal lock. Only time, process liveness and the transport are fake.
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '../../shared/sessionhost/protocol'
import { hostFolderId } from './hostRecord'
import { allocateHostSocketPath, HOST_STATE_FILE, SessionHostRefusal, type LauncherClient } from './launcher'

type Generation = 'X' | 'Y'
type Active = Generation | 'none'
type Marker = 'absent' | 'pending' | 'abandoning' | 'operator-abandoning'
type Answer = 'answers' | 'late' | 'paused' | 'gone'
type Place = 'root' | 'archive'
interface Layout {
  active: Active
  targetArchive?: 'retired' | 'double'
  excluded: Generation[]
  keys: Record<Generation, Place>
  records: Record<Generation, Place | 'none'>
}

const ids = { X: 'aaaaaaaaaaaa', Y: 'bbbbbbbbbbbb', fresh: 'ffffffffffff', untouched: 'cccccccccccc' }
const tokens = { X: '1'.repeat(64), Y: '2'.repeat(64), fresh: '3'.repeat(64) }
const pids = { X: 41, Y: 42, fresh: 43 }
const hash = (s: string): string => createHash('sha256').update(s).digest('hex')
const other = (g: Generation): Generation => (g === 'X' ? 'Y' : 'X')

// With no journal all six record/membership combinations exist. An eligible
// recordless target has a root key. An excluded active record is a cut in Fresh.
function stable(active: Active, excludedX: boolean): Layout {
  return {
    active,
    excluded: [...(excludedX ? ['X' as const] : []), ...(active === 'X' ? ['Y' as const] : [])],
    keys: { X: active === 'X' || !excludedX ? 'root' : 'archive', Y: active === 'X' ? 'archive' : 'root' },
    records: {
      X: active === 'X' ? 'root' : excludedX ? 'archive' : 'none',
      Y: active === 'X' ? 'archive' : active === 'Y' ? 'root' : 'none'
    }
  }
}

// A pending switch walks down this table; an abandoning switch walks back up.
// Before the list write either original membership is possible. Once the target
// record is published it is eligible. Reversing the target/incumbent columns
// also covers a new request for the outgoing generation while a switch is pending.
const cuts = [
  { at: 'journal', list: false, outgoingRecord: false, outgoingKey: false, incomingKey: false, published: false },
  { at: 'list', list: true, outgoingRecord: false, outgoingKey: false, incomingKey: false, published: false },
  { at: 'record away', list: true, outgoingRecord: true, outgoingKey: false, incomingKey: false, published: false },
  { at: 'key away', list: true, outgoingRecord: true, outgoingKey: true, incomingKey: false, published: false },
  { at: 'key back', list: true, outgoingRecord: true, outgoingKey: true, incomingKey: true, published: false },
  { at: 'publish', list: true, outgoingRecord: true, outgoingKey: true, incomingKey: true, published: true }
] as const
type Cut = (typeof cuts)[number]
interface Row {
  marker: Marker
  target: Generation
  prior: Layout
  current: Layout
  at: string
}
function switchLayout(prior: Layout, t: Generation, cut: Cut): Layout {
  const o = other(t)
  const layout = structuredClone(prior)
  if (cut.list) layout.excluded = [o]
  if (cut.outgoingRecord && prior.active === o) {
    layout.records[o] = 'archive'
    layout.active = 'none'
  }
  if (cut.outgoingKey) layout.keys[o] = 'archive'
  if (cut.incomingKey) layout.keys[t] = 'root'
  if (cut.published) {
    layout.active = t
    layout.records[t] = 'root'
  }
  return layout
}
const rows: Row[] = []
for (const active of ['X', 'Y', 'none'] as const)
  for (const excluded of [false, true]) {
    const layout = stable(active, excluded)
    rows.push({ marker: 'absent', target: 'X', prior: layout, current: layout, at: 'steady' })
  }
for (const targetArchive of ['retired', 'double'] as const) {
  const layout = { ...stable('Y', true), targetArchive }
  rows.push({ marker: 'absent', target: 'X', prior: layout, current: layout, at: targetArchive + ' archive' })
}
for (const marker of ['pending', 'abandoning'] as const)
  for (const target of ['X', 'Y'] as const) {
    const outgoing = other(target)
    // Include an already excluded outgoing record (a second Fresh interrupted at its list write).
    for (const initial of ['archived target', 'key only', 'recordless incumbent', 'excluded incumbent'] as const) {
      const recordless = initial === 'recordless incumbent',
        archived = initial !== 'key only'
      const prior: Layout = {
        active: recordless ? 'none' : outgoing,
        excluded: [],
        keys: { X: 'root', Y: 'root' },
        records: { X: 'none', Y: 'none' }
      }
      if (archived) {
        prior.keys[target] = 'archive'
        prior.records[target] = 'archive'
        prior.excluded.push(target)
      }
      if (!recordless) prior.records[outgoing] = 'root'
      if (initial === 'excluded incumbent') prior.excluded.push(outgoing)
      for (const cut of cuts) {
        if ((cut.at === 'record away' && recordless) || (cut.at === 'key back' && !archived)) continue
        rows.push({ marker, target, prior, current: switchLayout(prior, target, cut), at: initial + ' / ' + cut.at })
      }
    }
  }
// Fresh stopped between archiving a record and its key. Both generations
// are excluded, so a switch back has no incumbent. Also exercise a source
// with only an archived key, whose new active record must be synthesized.
for (const t of ['X', 'Y'] as const) {
  const o = other(t)
  const prior = stable('none', true)
  prior.excluded = [t, o]
  prior.keys = { X: 'archive', Y: 'archive' }
  prior.records = { X: 'archive', Y: 'archive' }
  prior.keys[t] = 'root'
  for (const cut of [cuts[0], cuts[5]])
    for (const marker of ['pending', 'abandoning'] as const)
      rows.push({
        marker,
        target: t,
        prior,
        current: switchLayout(prior, t, cut),
        at: 'record only, no incumbent / ' + cut.at
      })
}
for (const cut of [cuts[0], cuts[4], cuts[5]]) {
  const prior = stable('Y', true)
  prior.records.X = 'none'
  for (const marker of ['pending', 'abandoning'] as const)
    rows.push({
      marker,
      target: 'X',
      prior,
      current: switchLayout(prior, 'X', cut),
      at: 'archived key only / ' + cut.at
    })
}
// Operator rollback of a formerly eligible target must retain its key and exclude it.
for (const cut of [cuts[0], cuts[5]]) {
  const prior = stable('Y', false)
  rows.push({
    marker: 'operator-abandoning',
    target: 'X',
    prior,
    current: switchLayout(prior, 'X', cut),
    at: 'operator / ' + cut.at
  })
}
type Files = Record<string, string>
function manifest(root: string): Files {
  const result: Files = {}
  function walk(dir: string, prefix: string): void {
    for (const f of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, f.name),
        name = prefix + f.name
      if (f.isDirectory()) walk(path, name + '/')
      else if (f.isFile()) result[name] = readFileSync(path, 'utf8')
    }
  }
  walk(root, '')
  return result
}
const folder = 'session-host/'
const journal = (marker: Marker): string => folder + 'restore-' + marker + '.json'
const slot = (g: Generation): string => '1-' + ids[g]
function files(layout: Layout, records: Record<Generation, string>): Files {
  const result: Files = process.platform === 'darwin' ? { [folder + 'launcher.lock']: '' } : {}
  for (const g of ['X', 'Y'] as const) {
    let archive = folder + 'quarantine/' + slot(g)
    if (g === 'X' && layout.targetArchive === 'retired') archive = folder + 'retired/' + ids.X
    if (g === 'X' && layout.targetArchive === 'double') {
      archive = folder + 'quarantine/10-' + ids.X
      const older = folder + 'quarantine/9-' + ids.X
      result[older + '.json'] = JSON.stringify(JSON.parse(records.X))
      result[older + '.key'] = tokens.X
    }
    result[layout.keys[g] === 'root' ? folder + 'token-' + ids[g] : archive + '.key'] = tokens[g]
    if (layout.records[g] === 'root') result[HOST_STATE_FILE] = records[g]
    if (layout.records[g] === 'archive') result[archive + '.json'] = records[g]
  }
  result[folder + 'set-aside.json'] =
    JSON.stringify([ids.untouched, ...layout.excluded.map((g) => ids[g])].sort()) + '\n'
  result[folder + 'retired/' + ids.untouched + '.key'] = 'unrelated archived key'
  return result
}
function eligible(layout: Layout, g: Generation): boolean {
  return layout.keys[g] === 'root' && !layout.excluded.includes(g)
}

type Answers = Record<Generation, Answer>
function ordinary(layout: Layout, copy: boolean, answers: Answers): Generation | 'fresh' | 'refuse' {
  const g = layout.active
  if (!copy && g !== 'none' && eligible(layout, g)) {
    if (answers[g] === 'answers' || answers[g] === 'late') return g
    if (answers[g] === 'paused') return 'refuse'
  }
  const live = (['X', 'Y'] as const).filter((k) => eligible(layout, k) && answers[k] !== 'gone')
  if (!live.length) return 'fresh'
  if (copy || live.length > 1 || answers[live[0]] === 'paused') return 'refuse'
  return live[0]
}
for (const row of rows) {
  const { marker, target: t, prior, current } = row
  const title = `${marker} → ${t}, ${row.at}, record ${current.active}, excluded ${current.excluded.join('+') || 'none'}`
  const responses: Answers[] = (['answers', 'late', 'paused', 'gone'] as const).map((X) => ({ X, Y: 'answers' }))
  if (t === 'X' && row.at === 'archived target / publish')
    for (const Y of ['paused', 'gone'] as const) responses.push({ X: 'answers', Y })
  it.each(responses)(title + ' / X $X, Y $Y', async (answers) => {
    const answer = answers.X
    for (const copy of [false, true])
      for (const restore of [false, true]) {
        const temp = realpathSync(mkdtempSync(join(tmpdir(), 'mc-table-')))
        try {
          // Long paths select the stable socket directory, so the original host can
          // authenticate and explicitly disown a copy on POSIX as well as Windows.
          const suffix = process.platform === 'win32' ? '' : 'd'.repeat(95)
          const origin = join(temp, 's' + suffix),
            local = copy ? join(temp, 'c' + suffix) : origin
          mkdirSync(join(origin, 'session-host'), { recursive: true })
          const sourceId = hostFolderId(join(origin, 'session-host'))
          const sockets = {
            X: allocateHostSocketPath(origin, ids.X, process.platform),
            Y: allocateHostSocketPath(origin, ids.Y, process.platform),
            fresh: allocateHostSocketPath(origin, ids.fresh, process.platform)
          }
          const records = { X: '', Y: '' }
          for (const g of ['X', 'Y'] as const)
            records[g] = JSON.stringify(
              {
                socket: sockets[g],
                tokenFile: join(origin, 'session-host', 'token-' + ids[g]),
                pid: pids[g],
                startedAt: 100
              },
              null,
              2
            )
          const before = files(current, records),
            priorFiles = files(prior, records)
          if (marker !== 'absent') {
            const o = other(t),
              moveKey = prior.keys[t] === 'archive',
              moveRecord = prior.records[t] === 'archive',
              previous = prior.active === o || eligible(prior, o)
            before[journal(marker)] = JSON.stringify({
              id: ids[t],
              keyHash: hash(tokens[t]),
              recordHash: hash(records[t]),
              socketHash: hash(sockets[t]),
              folderId: sourceId,
              pid: pids[t],
              startedAt: 100,
              source: moveKey || moveRecord ? { area: 'quarantine', stem: slot(t) } : null,
              moveKey,
              moveRecord,
              wasSetAside: prior.excluded.includes(t),
              previous: previous
                ? {
                    id: ids[o],
                    hash: prior.active === o ? hash(records[o]) : null,
                    wasSetAside: prior.excluded.includes(o),
                    hasKey: true,
                    destination: { area: 'quarantine', stem: slot(o) }
                  }
                : null
            })
          }
          for (const [name, bytes] of Object.entries(before)) {
            const path = join(origin, name)
            mkdirSync(dirname(path), { recursive: true })
            writeFileSync(path, bytes, { mode: 0o600 })
          }
          if (copy) cpSync(origin, local, { recursive: true })
          // In both locations there is a second, populated folder outside the lock.
          // A write through a foreign record or a misplaced rename must be visible.
          const outside = copy ? origin : join(temp, 'neighbor')
          if (!copy) cpSync(origin, outside, { recursive: true })
          const roots = readdirSync(temp).sort()
          const localId = hostFolderId(join(local, 'session-host'))
          let clock = 0,
            spawns = 0
          let refusal: SessionHostRefusal | undefined
          const reply = await findOrStartHost<LauncherClient>({
            userDataDir: local,
            recovery: restore ? { restore: ids.X } : undefined,
            now: () => clock,
            sleep: async (ms) => {
              clock += ms
            },
            reuseTimeoutMs: 3000,
            reuseConnectTimeoutMs: 100,
            isPidAlive: (pid) => !(['X', 'Y'] as const).some((g) => pid === pids[g] && answers[g] === 'gone'),
            inspectProcess: async () => 'ours',
            randomHex: (n) => (n === 6 ? ids.fresh : tokens.fresh),
            spawn: () => {
              spawns++
              return { pid: pids.fresh }
            },
            connect: async (address, token) => {
              const g = (['X', 'Y', 'fresh'] as const).find((k) => address === sockets[k] && token === tokens[k])
              if (!g || (g === 'fresh' && !spawns) || (g !== 'fresh' && answers[g] === 'gone'))
                throw Object.assign(new Error('absent'), { code: 'ENOENT' })
              if (g !== 'fresh' && (answers[g] === 'paused' || (answers[g] === 'late' && clock < 800)))
                throw new Error('handshake timed out')
              return {
                hostInfo: {
                  protocol: PROTOCOL_VERSION,
                  hostPid: pids[g],
                  startedAt: 100,
                  folderId: g === 'fresh' ? localId : sourceId
                },
                close: () => undefined,
                acknowledgePublication: async () => {},
                request: async () => []
              }
            }
          }).then(
            (r) => r.state.pid,
            (e: unknown) => {
              if (!(e instanceof SessionHostRefusal)) throw e
              refusal = e
              return 'refuse' as const
            }
          )
          const unrelated = restore && !copy && marker === 'pending' && t !== 'X'
          const pending = marker === 'pending' && !copy && t === 'X' && answer === 'paused'
          const undo =
            marker === 'operator-abandoning' ||
            marker === 'abandoning' ||
            (marker === 'pending' && (copy || (t === 'X' && answer === 'gone')))
          const committed = marker === 'pending' && !pending && !undo
          const base = structuredClone(
            unrelated ? current : undo ? prior : committed ? switchLayout(prior, t, cuts[5]) : current
          )
          if (marker === 'operator-abandoning' && !base.excluded.includes(t)) base.excluded.push(t)
          // A local forward decision serves or conflicts with the request. A rollback
          // finishes first, so only its final layout can satisfy an ordinary active-X request.
          const explicit =
            restore && (marker === 'pending' || copy || base.active !== 'X' || base.excluded.includes('X'))
          const expected =
            unrelated || pending
              ? 'refuse'
              : explicit
                ? !copy && (answer === 'answers' || answer === 'late')
                  ? 'X'
                  : 'refuse'
                : ordinary(base, copy, answers)
          const context = { title, answer, copy, restore, expected }
          expect(reply, JSON.stringify(context)).toBe(expected === 'refuse' ? expected : pids[expected])
          expect(spawns).toBe(Number(expected === 'fresh'))
          const after = manifest(local)
          expect(readdirSync(temp).sort()).toEqual(roots)
          expect(manifest(outside)).toEqual(before)
          expect(after[folder + 'retired/' + ids.untouched + '.key']).toBe('unrelated archived key')
          for (const bytes of [
            tokens.X,
            tokens.Y,
            ...Object.values(priorFiles).filter((b) => Object.values(records).includes(b))
          ])
            expect(Object.values(after)).toContain(bytes)
          const list = JSON.parse(after[folder + 'set-aside.json'])
          const membership = new Set(base.excluded)
          if (explicit && expected === 'X') {
            membership.delete('X')
            if (base.active === 'Y' || (base.active === 'none' && eligible(base, 'Y') && answers.Y !== 'gone'))
              membership.add('Y')
          } else if (!explicit && !pending && !copy && base.active !== 'none' && answers[base.active] === 'gone') {
            membership.add(base.active)
          }
          expect(list).toEqual([ids.untouched, ...[...membership].map((g) => ids[g])].sort())
          if (expected !== 'refuse') expect(JSON.parse(after[HOST_STATE_FILE]).pid).toBe(reply)
          else {
            if (!refusal) throw new Error('Expected the typed launcher refusal')
            const recorded =
              !copy && base.active !== 'none' && eligible(base, base.active) && answers[base.active] !== 'gone'
            const ambiguous =
              !copy &&
              !recorded &&
              (['X', 'Y'] as const).every(
                (g) => eligible(base, g) && (answers[g] === 'answers' || answers[g] === 'late')
              )
            const fresh = !explicit && !pending
            expect(refusal.code).toBe(
              pending ? 'restore-target-unreachable' : fresh && ambiguous ? 'ambiguous' : 'identity-unknown'
            )
            expect(refusal.canStartFresh).toBe(fresh)
            const recordId = base.active
            const binding =
              recorded && recordId !== 'none'
                ? hash(
                    JSON.stringify([
                      join(local, HOST_STATE_FILE),
                      'record',
                      sockets[recordId],
                      join(local, folder, 'token-' + ids[recordId]),
                      pids[recordId],
                      100
                    ])
                  )
                : expect.stringMatching(/^[a-f0-9]{64}$/)
            expect(refusal.recoveryTarget).toEqual(fresh ? binding : undefined)
            expect(refusal.recovery).toEqual(pending ? { abandonRestore: ids[t] } : undefined)
            expect(refusal.expectedRecovery).toBe(pending ? hash(before[journal('pending')]) : undefined)
            if (pending) {
              expect(refusal.restoreTarget).toEqual({ id: ids[t], pid: pids[t], endpoint: sockets[t] })
              for (const guidance of [/retry/i, /go back/i, /sessions/i, /fresh/i, /quit/i])
                expect(refusal.message).toMatch(guidance)
            } else if (restore && !copy && marker === 'pending' && t === 'X' && answer === 'gone') {
              expect(refusal.message).toContain(ids.X)
              expect(refusal.message).toMatch(/no longer answers/i)
            } else if (unrelated) {
              expect(refusal.message).toContain(ids[t])
              expect(refusal.message).toContain(ids.X)
              expect(refusal.message).toMatch(/retry/i)
            }
          }
          if (current.targetArchive === 'double') {
            const older = folder + 'quarantine/9-' + ids.X
            for (const ext of ['.key', '.json']) expect(after[older + ext]).toBe(before[older + ext])
          }
          if (unrelated || pending || (explicit && reply === 'refuse')) {
            delete after[folder + 'host.log']
            expect(after).toEqual(undo && !unrelated ? files(base, records) : before)
          } else {
            expect(after[journal('pending')]).toBeUndefined()
            expect(after[journal('abandoning')]).toBeUndefined()
            expect(after[journal('operator-abandoning')]).toBeUndefined()
          }
        } finally {
          rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
        }
      }
  })
}
