import { afterEach, expect, it } from 'vitest'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  existsSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { trustClaudeFolder } from './claudeProfileConfig'
// Host-behaviour tests use a folder the host accepts, and the key that host must write for it.
const onWindows = process.platform === 'win32'
const REPO = onWindows ? 'C:\\repo' : '/repo'
const KEY = onWindows ? 'C:/repo' : '/repo'
const host = (raw: string): string => raw.replaceAll('"/repo"', JSON.stringify(KEY))
const roots: string[] = []
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })))
function fixture(raw: string): string {
  const root = mkdtempSync(join(tmpdir(), 'mc-folder-trust-'))
  roots.push(root)
  const file = join(root, '.claude.json')
  writeFileSync(file, raw)
  return file
}
it.each([
  [
    '{ "projects" : { "/repo" : { "hasTrustDialogAccepted" : false, "allowedTools":["Read"] } }, "keep":1e2 }',
    '{ "projects" : { "/repo" : { "hasTrustDialogAccepted" : true, "allowedTools":["Read"] } }, "keep":1e2 }'
  ],
  ['{"projects":{"/other":{"keep":1}}}', '{"projects":{"/other":{"keep":1},"/repo":{"hasTrustDialogAccepted":true}}}'],
  ['{ "keep" : 1e2 }', '{ "keep" : 1e2 ,"projects":{"/repo":{"hasTrustDialogAccepted":true}}}'],
  ['{"projects":{"/repo":{}}}', '{"projects":{"/repo":{"hasTrustDialogAccepted":true}}}']
])('carries only folder trust without changing other bytes: %s', async (raw, expected) => {
  const file = fixture(host(raw))
  await trustClaudeFolder(file, REPO)
  expect(readFileSync(file, 'utf8')).toBe(host(expected))
  await trustClaudeFolder(file, REPO)
  expect(readFileSync(file, 'utf8')).toBe(host(expected))
})
// POSIX only: on a Windows host the default platform is win32, and simulating darwin or linux there
// opens the temporary file read-only, which real Windows refuses to flush (EPERM). The Windows key
// and flush are proven for real by the Windows-host test below.
it.skipIf(onWindows).each([undefined, 'darwin', 'linux'] as const)(
  'keeps the POSIX projects key byte-identical (%s)',
  async (platform) => {
    const file = fixture('{ "keep" : 1e2 }')
    const cwd = '/home/me/my repo/./x/../a\\b//'
    await trustClaudeFolder(file, cwd, platform ? { platform } : {})
    expect(readFileSync(file, 'utf8')).toBe(
      `{ "keep" : 1e2 ,"projects":{${JSON.stringify(cwd)}:{"hasTrustDialogAccepted":true}}}`
    )
  }
)
it('writes the Windows projects key the way Claude Code does: forward slashes, drive letter as given', async () => {
  const file = fixture('{"projects":{"C:/Profiles/someone":{"hasTrustDialogAccepted":true}}}')
  expect(await trustClaudeFolder(file, 'C:\\work\\project', { platform: 'win32' })).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe(
    '{"projects":{"C:/Profiles/someone":{"hasTrustDialogAccepted":true},"C:/work/project":{"hasTrustDialogAccepted":true}}}'
  )
})
it('reads Windows trust under the same key, so a folder Claude already trusts is left alone', async () => {
  const raw = '{"projects":{"C:/work/trusted-repo":{"hasTrustDialogAccepted":true}}}'
  const file = fixture(raw)
  expect(await trustClaudeFolder(file, 'C:\\work\\trusted-repo', { platform: 'win32' })).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(raw)
})
it.each(['work\\repo', 'C:work\\repo', '\\work\\repo', '/work/repo', '\\\\server'])(
  'refuses a Windows folder without a drive root or UNC share: %s',
  async (cwd) => {
    const file = fixture('{}')
    await expect(trustClaudeFolder(file, cwd, { platform: 'win32' })).rejects.toThrow('absolute')
    expect(readFileSync(file, 'utf8')).toBe('{}')
  }
)
it.each([
  // Claude 2.1.332 uses forward slashes in Windows folder trust keys.
  ['C:\\work\\trailing\\', 'C:/work/trailing'],
  ['\\\\localhost\\C$\\work\\unc-share', '//localhost/C$/work/unc-share'],
  ['c:\\work\\lower', 'c:/work/lower'],
  // The launch starts Claude in win32.resolve(cwd); the key follows the same resolution.
  ['C:\\work\\\\repo\\\\', 'C:/work/repo'],
  ['C:\\work\\.\\x\\..\\repo', 'C:/work/repo'],
  ['C:/work/repo/', 'C:/work/repo'],
  ['\\\\localhost\\C$\\work\\unc\\', '//localhost/C$/work/unc']
])('writes the Windows key Claude looks up for %s', async (cwd, key) => {
  const file = fixture('{}')
  await trustClaudeFolder(file, cwd, { platform: 'win32' })
  expect(readFileSync(file, 'utf8')).toBe(`{"projects":{${JSON.stringify(key)}:{"hasTrustDialogAccepted":true}}}`)
})
it.runIf(onWindows)('records trust on a real Windows host with no file calls simulated', async () => {
  const file = fixture('{"projects":{"C:/Profiles/someone":{"hasTrustDialogAccepted":true}}}')
  expect(await trustClaudeFolder(file, 'C:\\work\\repo\\')).toBe(true)
  expect(readFileSync(file, 'utf8')).toBe(
    '{"projects":{"C:/Profiles/someone":{"hasTrustDialogAccepted":true},"C:/work/repo":{"hasTrustDialogAccepted":true}}}'
  )
  expect(readdirSync(join(file, '..'))).toEqual(['.claude.json'])
})
it('honors the same CLI lock and never writes while it is held', async () => {
  const file = fixture('{}')
  mkdirSync(file + '.lock')
  await expect(trustClaudeFolder(file, REPO, { lockTimeoutMs: 20 })).rejects.toThrow('Another Claude process')
  expect(readFileSync(file, 'utf8')).toBe('{}')
})
it.each(['{"projects":null}', '{"projects":{"/repo":[]}}', '{"projects":{},"projects":{}}'])(
  'refuses ambiguous or non-object paths without removing data: %s',
  async (raw) => {
    const file = fixture(host(raw))
    await expect(trustClaudeFolder(file, REPO)).rejects.not.toThrow('absolute')
    expect(readFileSync(file, 'utf8')).toBe(host(raw))
  }
)

it('leaves a missing Default config absent and requests the dialog fallback', async () => {
  const file = fixture('{}')
  unlinkSync(file)
  expect(await trustClaudeFolder(file, REPO)).toBe(true)
  expect(existsSync(file)).toBe(false)
  expect(existsSync(file + '.lock')).toBe(false)
})

it('reports an already-trusted target so switches skip the dialog fallback', async () => {
  const raw = host('{"projects":{"/repo":{"hasTrustDialogAccepted":true}},"keep":1e2}')
  const file = fixture(raw)
  expect(await trustClaudeFolder(file, REPO)).toBe(false)
  expect(readFileSync(file, 'utf8')).toBe(raw)
})
