import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { trustClaudeFolder } from './claudeProfileConfig'

// An unlocked writer replaces the config with invalid JSON right after its first read. A parser
// message would quote that text, and folder-trust errors now reach MCP replies.
let corruptAfterFirstRead: string | null = null
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      const value = fs.readFileSync(...args)
      if (corruptAfterFirstRead && String(args[0]) === corruptAfterFirstRead) {
        fs.writeFileSync(corruptAfterFirstRead, '{"apiKey":sk-secret}')
        corruptAfterFirstRead = null
      }
      return value
    }) as typeof fs.readFileSync
  }
})

// A folder the host accepts, and the key that host writes for it.
const onWindows = process.platform === 'win32'
const REPO = onWindows ? 'C:\\repo' : '/repo'
const KEY = onWindows ? 'C:/repo' : '/repo'

const roots: string[] = []
afterEach(() => roots.splice(0).forEach((r) => rmSync(r, { recursive: true, force: true })))

it('decides the trust write from one read, so a file changed after it cannot leak into an error', async () => {
  const root = mkdtempSync(join(tmpdir(), 'mc-folder-trust-race-'))
  roots.push(root)
  const file = join(root, '.claude.json')
  writeFileSync(file, '{}')
  corruptAfterFirstRead = file
  const outcome = await trustClaudeFolder(file, REPO).then(
    (value) => ({ value }),
    (error: unknown) => ({ error: String(error) })
  )
  expect(JSON.stringify(outcome)).not.toContain('sk-secret')
  expect(outcome).toEqual({ value: true })
  expect(readFileSync(file, 'utf8')).toBe(`{"projects":{${JSON.stringify(KEY)}:{"hasTrustDialogAccepted":true}}}`)
})
