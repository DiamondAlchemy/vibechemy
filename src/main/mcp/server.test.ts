import { afterEach, describe, expect, it, vi } from 'vitest'
import { channel } from 'node:diagnostics_channel'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PingRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { Preset } from '@shared/types'
import { ControlPlane } from '../control/ControlPlane'
import { openDatabase, type DB } from '../db/database'
import { MergeService } from '../git/MergeService'
import { MemoryStore } from '../memory/MemoryStore'
import { PresetRegistry } from '../presets/PresetRegistry'
import { ProjectStore } from '../projects/ProjectStore'
import { PtyBridge } from '../sessions/PtyBridge'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import * as tmux from '../sessions/tmux'
import { SessionManager } from '../sessions/SessionManager'
import { SettingsStore } from '../settings/SettingsStore'
import { startMcpServer, type McpHandle } from './server'

const presets: Preset[] = [{ id: 'sleeper', name: 'Sleeper', command: 'sleep', args: ['120'], env: {} }]
const INSERT =
  'INSERT INTO sessions (id,project_id,preset_id,tmux_name,cwd,title,status,created_at,last_seen_at,branch,origin_root) VALUES (?,?,?,?,?,?,?,?,?,?,?)'

const roots: string[] = []
const databases: DB[] = []
let handle: McpHandle | null = null

function fixture(): ControlPlane {
  const root = mkdtempSync(join(tmpdir(), 'mc-mcp-'))
  roots.push(root)
  const db = openDatabase(join(root, 'server.sqlite'))
  databases.push(db)
  const sessions = new SessionManager(db, PresetRegistry.from(presets), {
    ...tmux,
    listLiveSessions: async () => ({ ok: true, live: [] }),
    listInputPanes: async () => ({ ok: true, live: [], activePids: new Map() })
  })
  const merge = new MergeService(
    sessions,
    new PtyBridge(
      () => {},
      () => {}
    )
  )
  const projects = new ProjectStore(db)
  const projectRoot = mkdtempSync(join(tmpdir(), 'mc-mcp-project-'))
  roots.push(projectRoot)
  projects.createProject('Project One', projectRoot)
  db.prepare(INSERT).run('w1', null, 'sleeper', 'mc_w1', '/tmp', 'Sleeper', 'running', 1, 1, null, null)
  return new ControlPlane(
    sessions,
    merge,
    projects,
    () => {},
    () => {},
    new MemoryStore(join(root, 'global')),
    undefined,
    undefined,
    undefined,
    new SettingsStore(db)
  )
}

async function connect(url: string, token = 'sekret'): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function toolText(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { type: string; text: string }[])[0].text
}

const bodyLimit = 8 * 1024 * 1024

function initializeBody(id: string): Buffer {
  const body = {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } }
  }
  return Buffer.from(JSON.stringify(body))
}

function postBody(
  url: string,
  send: (request: ClientRequest) => void
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      url,
      {
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(4000),
        headers: {
          authorization: 'Bearer sekret',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream'
        }
      },
      (response) => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (text: string) => {
          body += text
        })
        response.once('error', reject)
        response.once('end', () => resolve({ status: response.statusCode, body }))
      }
    )
    request.once('error', reject)
    send(request)
  })
}

afterEach(async () => {
  if (handle) await handle.stop()
  handle = null
  while (databases.length) databases.pop()!.close()
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true })
})

describe('MCP control-plane server', () => {
  it('round-trips dialog keys and rejects text before reaching the control plane', async () => {
    const answerDialog = vi.fn(async () => ({ ok: true, pane: 'Next option' }))
    handle = await startMcpServer({ cp: { answerDialog } as unknown as ControlPlane, token: 'fixture', port: 0 })
    const client = new Client({ name: 'dialog-test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { authorization: 'Bearer fixture' } }
      })
    )
    try {
      const response = await client.callTool({ name: 'answer_dialog', arguments: { workerId: 'w', key: '2' } })
      expect(answerDialog).toHaveBeenCalledExactlyOnceWith('w', '2')
      expect(JSON.parse((response.content as { text: string }[])[0].text)).toEqual({ ok: true, pane: 'Next option' })
      const refused = await client.callTool({ name: 'answer_dialog', arguments: { workerId: 'w', key: 'Enter Down' } })
      expect(refused.isError).toBe(true)
      expect(answerDialog).toHaveBeenCalledOnce()
    } finally {
      await client.close()
    }
  })
  it('passes one-pane account switches and interruption confirmation through the MCP transport', async () => {
    const switchAccount = vi.fn(async () => ({ ok: true, sessionId: 'worker', conversationId: null, picker: true }))
    handle = await startMcpServer({ cp: { switchAccount } as unknown as ControlPlane, token: 'fixture', port: 0 })
    const client = new Client({ name: 'switch-test', version: '0.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { authorization: 'Bearer fixture' } }
      })
    )
    try {
      const response = await client.callTool({
        name: 'switch_account',
        arguments: { workerId: 'worker', profileId: null, interruptConfirmed: true }
      })
      expect(switchAccount).toHaveBeenCalledWith('worker', null, true)
      expect(JSON.parse((response.content as { text: string }[])[0].text)).toMatchObject({
        ok: true,
        sessionId: 'worker',
        picker: true
      })
      await client.callTool({ name: 'switch_account', arguments: { workerId: 'worker', profileId: 'p2' } })
      expect(switchAccount).toHaveBeenLastCalledWith('worker', 'p2', undefined)
    } finally {
      await client.close()
    }
  })
  it('registers an existing folder once and explains an invalid path over MCP', async () => {
    const cp = fixture()
    const notify = vi.fn()
    cp.installProjectsNotifier(notify)
    handle = await startMcpServer({ cp, token: 'fixture', port: 0 })
    const client = await connect(handle.url, 'fixture')
    const folder = mkdtempSync(join(tmpdir(), 'register-project-'))
    roots.push(folder)
    const register = (path: string): ReturnType<Client['callTool']> => client.callTool({ name: 'register_project', arguments: { name: 'Fresh', path } })
    try {
      const created = JSON.parse(toolText(await register(folder)))
      expect(created).toEqual({ id: expect.any(String), name: 'Fresh', rootPath: realpathSync.native(folder), existing: false })
      expect(JSON.parse(toolText(await register(folder + '/')))).toEqual({ ...created, existing: true })
      const refused = await register('relative/repo')
      expect(refused.isError).toBe(true)
      expect(toolText(refused)).toContain('Not an absolute path on this machine')
      expect(notify).toHaveBeenCalledOnce()
    } finally {
      await client.close()
    }
  })

  it('accepts the correct bearer and rejects same-length, shorter and longer wrong tokens', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    for (const token of ['sekreT', 'sekre', 'sekret0']) {
      const response = await fetch(handle.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}'
      })
      expect(response.status).toBe(401)
      expect(await response.text()).toBe('unauthorized')
    }
    const client = await connect(handle.url, 'sekret')
    await client.close()
  })

  it('accepts bare Authorization and X-API-Key token forms', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    for (const headers of [{ authorization: 'sekret' }, { 'x-api-key': 'sekret' }] as Array<Record<string, string>>) {
      const response = await fetch(handle.url, { method: 'POST', headers, body: '{}' })
      expect(response.status).not.toBe(401)
    }
  })

  it('returns the spec-compliant response for an unknown session id', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const response = await fetch(handle.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sekret',
        'mcp-session-id': 'stale'
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 })
    })
    for (const method of ['GET', 'DELETE']) {
      const stale = await fetch(handle.url, {
        method,
        headers: { authorization: 'Bearer sekret', accept: 'text/event-stream', 'mcp-session-id': 'stale' }
      })
      expect(stale.status).toBe(404)
      expect(await stale.text()).toBe('Session not found')
    }
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null
    })
  })

  it('pings live sessions on the keepalive interval', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0, keepaliveMs: 50 })
    const client = new Client({ name: 'test-client', version: '0.0.0' })
    let pings = 0
    client.setRequestHandler(PingRequestSchema, () => {
      pings++
      return {}
    })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { authorization: 'Bearer sekret' } }
      })
    )
    const deadline = Date.now() + 5000
    while (pings === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25))
    expect(pings).toBeGreaterThanOrEqual(1)
    await client.close()
  })

  it('exposes only the retained core tools and serves list_workers', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const client = await connect(handle.url)
    const tools = await client.listTools()
    expect(tools.tools.find((t) => t.name === 'spawn_worker')?.description).toContain(
      'inspect that existing pane before retrying'
    )
    expect(tools.tools.find((t) => t.name === 'send_to_worker')?.description).toContain('blocked-dialog')
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      'answer_dialog',
      'await_event',
      'configure_agents',
      'discard_worker',
      'get_agent_config',
      'get_day_digest',
      'get_diff',
      'get_memory',
      'get_standards',
      'list_artifacts',
      'list_knowledge',
      'list_leftovers',
      'list_presets',
      'list_projects',
      'list_workers',
      'log_outcome',
      'log_standard',
      'merge_worker',
      'note_learning',
      'open_artifact',
      'read_output',
      'register_project',
      'search_knowledge',
      'send_to_worker',
      'set_task',
      'spawn_worker',
      'switch_account',
      'update_outcome',
      'update_standard'
    ])
    const listed = await client.callTool({ name: 'list_workers', arguments: {} })
    expect(listed.isError).not.toBe(true)
    expect(JSON.parse(toolText(listed))).toEqual([])
    const [, extra] = listed.content as { type: string; text: string }[]
    expect(JSON.parse(extra.text)).toHaveProperty('headroom')
    const sent = await client.callTool({ name: 'send_to_worker', arguments: { workerId: 'w1', text: 'hello' } })
    expect(JSON.parse(toolText(sent))).toMatchObject({
      ok: false,
      message: expect.stringContaining('worker w1 is not running')
    })
    await client.close()
  })

  it('retries EADDRINUSE and binds after the predecessor exits', async () => {
    const blocker = createNetServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    const port = typeof address === 'object' && address ? address.port : 0
    setTimeout(() => blocker.close(), 75)
    handle = await startMcpServer({
      cp: fixture(),
      token: 'sekret',
      port,
      listenRetryDelaysMs: [50, 50, 200, 200]
    })
    expect((await fetch(handle.url, { method: 'POST', body: '{}' })).status).toBe(401)
  })

  it('rejects EADDRINUSE after the retry schedule is exhausted', async () => {
    const blocker = createNetServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const address = blocker.address()
    const port = typeof address === 'object' && address ? address.port : 0
    try {
      await expect(
        startMcpServer({ cp: fixture(), token: 'sekret', port, listenRetryDelaysMs: [10] })
      ).rejects.toMatchObject({ code: 'EADDRINUSE' })
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('round-trips a long UTF-8 learning through project memory', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const client = await connect(handle.url)
    try {
      const projects = await client.callTool({ name: 'list_projects', arguments: {} })
      const projectId = JSON.parse(toolText(projects))[0].id
      const text = 'é中🚀'.repeat(40_000)
      const saved = await client.callTool({ name: 'note_learning', arguments: { projectId, text } })
      expect(JSON.parse(toolText(saved)).ok).toBe(true)
      const memory = await client.callTool({ name: 'get_memory', arguments: { projectId } })
      expect(JSON.parse(toolText(memory)).learnings).toContain(text)
    } finally {
      await client.close()
    }
  })

  it('preserves a UTF-8 character split between two request writes', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const { port, url } = handle
    const id = 'split-🚀'
    const bytes = initializeBody(id)
    const split = bytes.indexOf('🚀') + 2
    const requests = channel('http.server.request.start')
    let upload: ClientRequest
    function observeRequest(message: unknown): void {
      const { request } = message as { request: IncomingMessage }
      if (request.socket.localPort !== port) return
      // Send the rest only after the server has read the first two bytes of the character.
      let received = 0
      request.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (received === split) upload.end(bytes.subarray(split))
      })
    }
    requests.subscribe(observeRequest)
    try {
      const response = await postBody(url, (request) => {
        upload = request
        request.write(bytes.subarray(0, split))
      })
      expect(response.status).toBe(200)
      expect(response.body).toContain(JSON.stringify(id))
    } finally {
      requests.unsubscribe(observeRequest)
    }
  })

  it('allows a request body exactly at the byte limit', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const response = await postBody(handle.url, (request) => {
      request.setHeader('content-length', bodyLimit)
      request.end('{}'.padEnd(bodyLimit))
    })
    expect(response.status).not.toBe(413)
  })

  it('refuses a body one byte over the limit and serves a fresh connection', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const oversized = await fetch(handle.url, {
      method: 'POST',
      headers: { authorization: 'Bearer sekret', 'content-type': 'application/json' },
      body: '{}'.padEnd(bodyLimit + 1),
      signal: AbortSignal.timeout(4000)
    })
    expect(oversized.status).toBe(413)
    expect(await oversized.text()).toBe('request too large')
    const next = await postBody(handle.url, (request) => request.end(initializeBody('after-limit')))
    expect(next.status).toBe(200)
    expect(next.body).toContain('"after-limit"')
  })

  it('refuses a chunked upload that crosses the byte limit', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const response = await postBody(handle.url, (request) => {
      request.write('{}'.padEnd(bodyLimit))
      request.end(' ')
    })
    expect(response).toEqual({ status: 413, body: 'request too large' })
  })

  it('delivers worker events through await_event', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const client = await connect(handle.url)
    await client.callTool({ name: 'set_task', arguments: { workerId: 'w1', state: 'needs_review' } })
    const result = JSON.parse(toolText(await client.callTool({ name: 'await_event', arguments: { timeoutMs: 1000 } })))
    expect(result.events).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'worker_state', workerId: 'w1' })])
    )
    await client.close()
  })

  it('does not turn an all-unknown event filter into a firehose', async () => {
    handle = await startMcpServer({ cp: fixture(), token: 'sekret', port: 0 })
    const client = await connect(handle.url)
    await client.callTool({ name: 'set_task', arguments: { workerId: 'w1', state: 'needs_review' } })
    const result = JSON.parse(
      toolText(
        await client.callTool({
          name: 'await_event',
          arguments: { kinds: ['worker_stat'], timeoutMs: 10 }
        })
      )
    )
    expect(result.events).toEqual([])
    await client.close()
  })
})
