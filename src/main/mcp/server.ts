import { writePrivateFile } from '../files/writePrivateFile'
import { DIALOG_KEYS } from '@shared/terminal/dialogKeys'
import http from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream, lstatSync, readFileSync, statSync } from 'node:fs'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { clampAwaitTimeoutMs, isControlEventKind } from '../control/ControlEventHub'
import type { ControlPlane } from '../control/ControlPlane'
import { PRODUCT_IDENTITY } from '@shared/product'
import { SHARE_ROUTE_PREFIX, contentDisposition, tokenFromPath } from '@shared/artifacts/share'

export function loadOrCreateToken(file: string): string {
  let token = ''
  try {
    const entry = lstatSync(file)
    if (entry.isFile() && entry.nlink === 1) token = readFileSync(file, 'utf8').trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (!token) token = randomBytes(32).toString('hex')
  // Atomic replacement repairs old public modes and replaces links without writing through them.
  writePrivateFile(file, token)
  return token
}

function tokenMatches(presented: string, expected: string): boolean {
  const actual = Buffer.from(presented, 'utf8')
  const wanted = Buffer.from(expected, 'utf8')
  return actual.length === wanted.length && timingSafeEqual(actual, wanted)
}

function jsonText(value: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

export function buildMcpServer(control: ControlPlane): McpServer {
  const server = new McpServer({ name: PRODUCT_IDENTITY.mcpServerName, version: '0.1.0' })

  server.registerTool(
    'list_projects',
    { title: 'List projects', description: 'List registered projects.', inputSchema: {} },
    async () => jsonText(control.listProjects())
  )
  server.registerTool(
    'register_project',
    {
      title: 'Register project',
      description:
        "Register an EXISTING folder on THIS machine (the one whose Vibechemy receives the call) as a project, like the app's New project button, so its workers group under it. path: absolute for this machine (C:\\... or \\\\server\\share\\... on Windows, /... elsewhere) or starting with ~; the folder is never created. Refused: the home folder, a filesystem root, anything inside Vibechemy's runtime folder (its worktrees included) or any Vibechemy data folder on this machine, and on macOS a path under /System/Volumes/Data (give the ordinary path). name: 1-80 characters, no control characters or line breaks. If the same real folder is already registered (also through a link, in another case on a case-insensitive disk, or by a Windows short name), that project comes back with existing:true and nothing is created. Returns {id, name, rootPath, existing}; rootPath is the operating system's canonical path and may differ from the path given (on Windows a mapped drive letter comes back as its \\\\server\\share path). There is no unregister or rename tool.",
      inputSchema: { name: z.string(), path: z.string() }
    },
    async ({ name, path }) => jsonText(control.registerProject({ name, path }))
  )
  server.registerTool(
    'answer_dialog',
    {
      title: 'Answer a worker dialog',
      description:
        'Answer an open dialog or picker in a running worker pane with ONE named key. Use when send_to_worker returned blocked-dialog or a pane shows a prompt; never to type text. Returns the last 12 pane lines after the key so you can inspect the result.',
      inputSchema: { workerId: z.string(), key: z.enum(DIALOG_KEYS) }
    },
    async ({ workerId, key }) => jsonText(await control.answerDialog(workerId, key))
  )
  server.registerTool(
    'switch_account',
    {
      title: 'Switch one Claude pane account',
      description:
        'Relaunch one existing Claude worker or orchestrator IN PLACE on another roster login. For a legacy profile pane, the same profileId isolates its login in place on its private config and keeps the same credential store. profileId is a Claude account roster id, or null for Default login. Keeps its row, tmux pane, cwd/worktree, role, model, MCP and exact conversation when proven; otherwise opens the resume picker and reports picker:true. No other pane changes. If requiresConfirmation:true, ask the operator before retrying with interruptConfirmed:true (interrupts the active turn). Never use /login to switch just one pane: it changes every pane sharing that login.',
      inputSchema: {
        workerId: z.string(),
        profileId: z.string().nullable(),
        interruptConfirmed: z.boolean().optional()
      }
    },
    async ({ workerId, profileId, interruptConfirmed }) =>
      jsonText(await control.switchAccount(workerId, profileId, interruptConfirmed))
  )
  server.registerTool(
    'list_presets',
    { title: 'List presets', description: 'List spawnable worker presets.', inputSchema: {} },
    async () => jsonText(control.listPresets())
  )
  server.registerTool(
    'get_memory',
    {
      title: 'Get project memory',
      description: 'Read shared global, project, and learning memory for a project.',
      inputSchema: { projectId: z.string() }
    },
    async ({ projectId }) => jsonText(control.getMemory(projectId))
  )
  server.registerTool(
    'note_learning',
    {
      title: 'Record a learning',
      description: 'Append a durable learning to a project.',
      inputSchema: { projectId: z.string(), text: z.string() }
    },
    async ({ projectId, text }) => jsonText(control.noteLearning(projectId, text))
  )
  server.registerTool(
    'list_workers',
    {
      title: 'List workers',
      description:
        'List running/detached Vibechemy worker sessions (optionally scoped to one projectId). Each worker also includes tmuxName, task, taskState, owner, inputState (working | idle | waiting | unknown; null for non-Claude), waitingFor, lastActivityAt (ISO registry statusUpdatedAt/updatedAt for Claude, else row lastSeenAt; null if Claude evidence is unavailable), and paneName (Claude registry name or null). waiting means a dialog is open: use answer_dialog instead of send_to_worker. The first content item is the worker array; a second item is {"headroom": {ptySlotsUsed, ptySlotsMax, memoryPressure}} — Mac-wide pty table usage and memory level (100 = normal).',
      inputSchema: { projectId: z.string().nullable().optional() }
    },
    // Headroom rides as a SECOND content item so every existing consumer of the first item (a bare
    // worker array) is untouched.
    async ({ projectId }) => {
      const [workers, headroom] = await Promise.all([control.listWorkers(projectId), control.headroom()])
      return {
        content: [...jsonText(workers).content, { type: 'text' as const, text: JSON.stringify({ headroom }) }]
      }
    }
  )
  server.registerTool(
    'list_leftovers',
    {
      title: 'List leftover worktrees',
      description: 'List closed isolated workers whose worktrees remain on disk.',
      inputSchema: { projectId: z.string().nullable().optional() }
    },
    async ({ projectId }) => jsonText(await control.listLeftovers(projectId))
  )
  server.registerTool(
    'get_agent_config',
    {
      title: 'Get agent config',
      description: 'Read the editable agent model and preset configuration.',
      inputSchema: {}
    },
    async () => jsonText(control.getAgentConfig())
  )
  server.registerTool(
    'configure_agents',
    {
      title: 'Configure agents',
      description: 'Update the editable model, OpenCode, custom-agent, or account roster.',
      inputSchema: {
        action: z.enum([
          'set_model',
          'add_opencode_model',
          'remove_opencode_model',
          'add_custom_agent',
          'remove_custom_agent',
          'add_account',
          'rename_account',
          'set_account_role',
          'remove_account'
        ]),
        family: z.enum(['claude', 'codex']).optional(),
        role: z.enum(['lead', 'worker']).optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        label: z.string().optional(),
        slug: z.string().optional(),
        command: z.string().optional(),
        ref: z.string().optional(),
        accountRole: z.enum(['orchestrator', 'both']).optional()
      }
    },
    async (input) =>
      jsonText(control.configureAgents(input as unknown as Parameters<typeof control.configureAgents>[0]))
  )
  server.registerTool(
    'spawn_worker',
    {
      title: 'Spawn worker',
      description:
        'Spawn an agent in a pane from a preset id. isolate=true gives it its own git worktree+branch. An optional task is delivered as a bracketed paste and verified by composer read-back; submitted verifies composer submission; enter-sent is transport-only success for panes without a recognised composer. Any other first-task delivery is reported as a spawn error with the worker id and composer excerpt when available, so inspect that existing pane before retrying. Provide cwd or projectId.',
      inputSchema: {
        presetId: z.string(),
        cwd: z.string().optional(),
        projectId: z.string().nullable().optional(),
        isolate: z.boolean().optional(),
        task: z.string().optional(),
        owner: z.string().optional(),
        callsign: z.string().optional(),
        model: z.string().optional(),
        effort: z.string().optional()
      }
    },
    async ({ presetId, cwd, projectId, isolate, task, owner, callsign, model, effort }) =>
      jsonText(await control.spawnWorker({ presetId, cwd, projectId, isolate, task, owner, callsign, model, effort }))
  )
  server.registerTool(
    'send_to_worker',
    {
      title: 'Send to worker',
      description:
        'Deliver text to a RUNNING worker as a bracketed paste, verified by composer read-back — use this to CONTINUE or STEER an existing agent. Prefer this over spawn_worker when an agent with the right context is already running. Delivery values: submitted = staged text left the composer after Enter (submitted or queued, not proof of a model reply); staged = text remains after two Enter attempts; not-staged = text was not observed after one paste retry; blocked-dialog = Claude is waiting for a dialog answer and nothing was typed (use answer_dialog); enter-sent = Enter was sent for empty text or a pane without a recognised composer, without submission verification; pane-gone = target disappeared; send-failed = terminal delivery or verification failed. staged and not-staged include composer (last six nonempty lines, max 400 chars). Empty sends also refuse open Claude dialogs.',
      inputSchema: { workerId: z.string(), text: z.string() }
    },
    async ({ workerId, text }) => jsonText(await control.sendToWorker(workerId, text))
  )
  server.registerTool(
    'set_task',
    {
      title: 'Set worker task',
      description: 'Update a worker task and self-reported state.',
      inputSchema: {
        workerId: z.string(),
        task: z.string().optional(),
        state: z.enum(['working', 'needs_review', 'blocked', 'done']).optional()
      }
    },
    async ({ workerId, task, state }) => jsonText(control.setTask(workerId, { task, state }))
  )
  server.registerTool(
    'get_diff',
    {
      title: 'Get worker diff',
      description: 'Show an isolated worker diff against its origin branch.',
      inputSchema: { workerId: z.string() }
    },
    async ({ workerId }) => jsonText(await control.getDiff(workerId))
  )
  server.registerTool(
    'read_output',
    {
      title: 'Read worker output',
      description: 'Read recent terminal output from a worker.',
      inputSchema: { workerId: z.string(), lines: z.number().optional() }
    },
    async ({ workerId, lines }) => jsonText(await control.readOutput(workerId, lines))
  )
  server.registerTool(
    'merge_worker',
    {
      title: 'Merge worker',
      description: 'Merge an isolated worker locally and clean up its worktree.',
      inputSchema: { workerId: z.string() }
    },
    async ({ workerId }) => jsonText(await control.mergeWorker(workerId))
  )
  server.registerTool(
    'discard_worker',
    {
      title: 'Discard worker',
      description: 'Close a worker and remove its clean isolated worktree.',
      inputSchema: { workerId: z.string() }
    },
    async ({ workerId }) => jsonText(await control.discardWorker(workerId))
  )
  server.registerTool(
    'get_day_digest',
    {
      title: 'Get day digest',
      description: 'Summarize activity and knowledge since a timestamp or local midnight.',
      inputSchema: { projectId: z.string().nullable().optional(), sinceMs: z.number().optional() }
    },
    async ({ projectId, sinceMs }) => jsonText(control.dayDigest({ projectId, sinceMs }))
  )
  server.registerTool(
    'log_outcome',
    {
      title: 'Log outcome',
      description: 'Record a feature or bug in project knowledge.',
      inputSchema: {
        projectId: z.string().nullable().optional(),
        type: z.enum(['feature', 'bug']),
        title: z.string(),
        detail: z.string().optional(),
        status: z.string().optional(),
        branch: z.string().nullable().optional()
      }
    },
    async ({ projectId, type, title, detail, status, branch }) =>
      jsonText(control.logOutcome({ projectId, type, title, detail, status, branch }))
  )
  server.registerTool(
    'update_outcome',
    {
      title: 'Update outcome',
      description: 'Update a feature or bug record.',
      inputSchema: {
        id: z.string(),
        status: z.string().optional(),
        detail: z.string().optional(),
        title: z.string().optional()
      }
    },
    async ({ id, status, detail, title }) => jsonText(control.updateOutcome(id, { status, detail, title }))
  )
  server.registerTool(
    'search_knowledge',
    {
      title: 'Search knowledge',
      description: 'Search feature and bug records.',
      inputSchema: { query: z.string(), projectId: z.string().nullable().optional() }
    },
    async ({ query, projectId }) => jsonText(control.searchKnowledge(query, projectId))
  )
  server.registerTool(
    'list_knowledge',
    {
      title: 'List knowledge',
      description: 'List feature and bug records with optional filters.',
      inputSchema: {
        projectId: z.string().nullable().optional(),
        type: z.enum(['feature', 'bug']).optional(),
        status: z.string().optional()
      }
    },
    async ({ projectId, type, status }) => jsonText(control.listKnowledge({ projectId, type, status }))
  )
  server.registerTool(
    'list_artifacts',
    {
      title: 'List artifacts',
      description:
        "List the user's agent-created files in their configured artifacts directory (pdf / image / html / other, newest first) — so you can reference or point them at what's been produced. Read-only; returns a message if no artifacts directory is set.",
      inputSchema: {}
    },
    async () => jsonText(control.listArtifacts())
  )
  server.registerTool(
    'open_artifact',
    {
      title: 'Open an artifact for the user',
      description:
        "Surface one artifact in Vibechemy's viewer so the user actually sees it (e.g. a report or screenshot you just produced). Pass `nameOrPath` — the file name from list_artifacts or its full path. Opens the right-side viewer to that file. Returns a message if it can't be found.",
      inputSchema: { nameOrPath: z.string() }
    },
    async ({ nameOrPath }) => jsonText(control.openArtifact(nameOrPath))
  )
  server.registerTool(
    'get_standards',
    {
      title: 'Get standards',
      description: 'Read active global and project coding standards.',
      inputSchema: { projectId: z.string().nullable().optional() }
    },
    async ({ projectId }) => jsonText(control.getStandards(projectId))
  )
  server.registerTool(
    'log_standard',
    {
      title: 'Log standard',
      description: 'Record a coding standard.',
      inputSchema: {
        projectId: z.string().nullable().optional(),
        category: z.enum(['style', 'naming', 'testing', 'git', 'arch', 'deps', 'models', 'general']),
        rule: z.string(),
        detail: z.string().optional(),
        // npm/npx/pnpm/yarn/node/make/pytest/go/cargo/vitest/jest/tsc/eslint/prettier/ruff/git/echo
        sort: z.number().optional()
      }
    },
    async ({ projectId, category, rule, detail, sort }) =>
      jsonText(control.logStandard({ projectId, category, rule, detail, sort }))
  )
  server.registerTool(
    'update_standard',
    {
      title: 'Update standard',
      description: 'Edit or retire a coding standard.',
      inputSchema: {
        id: z.string(),
        rule: z.string().optional(),
        detail: z.string().optional(),
        category: z.enum(['style', 'naming', 'testing', 'git', 'arch', 'deps', 'models', 'general']).optional(),
        status: z.enum(['active', 'retired']).optional(),
        sort: z.number().optional()
      }
    },
    async ({ id, rule, detail, category, status, sort }) =>
      jsonText(control.updateStandard(id, { rule, detail, category, status, sort }))
  )
  server.registerTool(
    'await_event',
    {
      title: 'Await control event',
      description: 'Wait for a worker lifecycle event or a timeout.',
      inputSchema: {
        sinceSeq: z.number().int().min(0).optional(),
        kinds: z.array(z.string()).optional(),
        timeoutMs: z.number().int().optional()
      }
    },
    async ({ sinceSeq, kinds, timeoutMs }) => {
      const filtered = kinds === undefined ? undefined : kinds.filter(isControlEventKind)
      return jsonText(
        await control.awaitEvent({ sinceSeq, kinds: filtered, timeoutMs: clampAwaitTimeoutMs(timeoutMs) })
      )
    }
  )

  return server
}

export interface McpHandle {
  port: number
  url: string
  stop: () => Promise<void>
}

/** Count bytes even on chunked uploads. A partial body must never reach the JSON parser. */
async function readRequestBody(request: http.IncomingMessage, limit: number): Promise<string | null> {
  if (Number(request.headers['content-length']) > limit) {
    request.resume()
    return null
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += bytes.length
    if (size > limit) {
      request.resume()
      return null
    }
    chunks.push(bytes)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

export function startMcpServer(options: {
  cp: ControlPlane
  token: string
  port: number
  host?: string
  keepaliveMs?: number
  listenRetryDelaysMs?: number[]
  /** Resolve a share token to the artifact it names. The token IS the credential, so this route
   * is pre-auth by design and can return only an already-contained artifact chosen at mint time. */
  resolveShare?: (token: string) => { path: string; filename: string } | null
}): Promise<McpHandle> {
  const host = options.host ?? '127.0.0.1'
  const transports: Record<string, StreamableHTTPServerTransport> = {}
  const servers: Record<string, McpServer> = {}
  const httpServer = http.createServer(async (request, response) => {
    try {
      const requestPath = (request.url ?? '').split('?')[0]
      if (request.method === 'GET' && requestPath.startsWith(SHARE_ROUTE_PREFIX)) {
        // tokenFromPath accepts exactly 64 hex characters. A request-supplied path can never
        // reach the filesystem; the token resolves only to the absolute path stored at mint time.
        const token = tokenFromPath(requestPath)
        const hit = token && options.resolveShare ? options.resolveShare(token) : null
        if (!hit) {
          response.writeHead(404, { 'content-type': 'text/plain' }).end('This link has expired or is not valid.')
          return
        }
        let size = 0
        try {
          const stat = statSync(hit.path)
          if (!stat.isFile()) throw new Error('not a file')
          size = stat.size
        } catch {
          response.writeHead(404, { 'content-type': 'text/plain' }).end('That file is no longer available.')
          return
        }
        response.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': String(size),
          'content-disposition': contentDisposition(hit.filename),
          // A shared link is a one-off hand-off; never let a proxy or browser keep a copy.
          'cache-control': 'no-store, private',
          'x-content-type-options': 'nosniff'
        })
        createReadStream(hit.path).pipe(response)
        return
      }
      const authorization = (request.headers['authorization'] as string | undefined) ?? ''
      const apiKey = (request.headers['x-api-key'] as string | undefined) ?? ''
      const presented = authorization.replace(/^Bearer\s+/i, '').trim() || apiKey.trim()
      if (!tokenMatches(presented, options.token)) {
        response.writeHead(401).end('unauthorized')
        return
      }
      if (requestPath !== '/mcp') {
        response.writeHead(404).end('not found')
        return
      }

      if (request.method === 'POST') {
        const raw = await readRequestBody(request, 8 * 1024 * 1024)
        if (raw === null) {
          response.writeHead(413).end('request too large')
          return
        }
        const body = raw ? JSON.parse(raw) : undefined
        const sessionId = request.headers['mcp-session-id'] as string | undefined
        let transport = sessionId ? transports[sessionId] : undefined

        if (!transport && isInitializeRequest(body)) {
          const server = buildMcpServer(options.cp)
          let newSessionId: string | undefined
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            enableDnsRebindingProtection: false,
            onsessioninitialized: (id) => {
              newSessionId = id
              transports[id] = transport!
              servers[id] = server
            }
          })
          transport.onclose = () => {
            if (!newSessionId) return
            delete transports[newSessionId]
            delete servers[newSessionId]
          }
          await server.connect(transport)
        }
        if (!transport) {
          response.writeHead(404, { 'content-type': 'application/json' })
          response.end(
            JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null })
          )
          return
        }
        await transport.handleRequest(request, response, body)
        return
      }

      if (request.method === 'GET' || request.method === 'DELETE') {
        const sessionId = request.headers['mcp-session-id'] as string | undefined
        const transport = sessionId ? transports[sessionId] : undefined
        if (!transport) {
          response.writeHead(404).end('Session not found')
          return
        }
        await transport.handleRequest(request, response)
        return
      }

      response.writeHead(405).end('method not allowed')
    } catch {
      if (!response.headersSent) response.writeHead(500).end('error')
    }
  })

  httpServer.keepAliveTimeout = 65_000
  httpServer.headersTimeout = 70_000

  const keepalive = setInterval(() => {
    for (const server of Object.values(servers)) server.server.ping().catch(() => {})
  }, options.keepaliveMs ?? 45_000)
  keepalive.unref()

  const retryDelays = options.listenRetryDelaysMs ?? [500, 1000, 2000, 4000, 5000, 5000, 5000, 5000]
  return new Promise<McpHandle>((resolvePromise, reject) => {
    let attempt = 0
    httpServer.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE' && attempt < retryDelays.length) {
        const delay = retryDelays[attempt++]
        console.warn(`[mcp] port ${options.port} busy — retrying in ${delay}ms`)
        setTimeout(() => httpServer.listen(options.port, host), delay).unref()
        return
      }
      clearInterval(keepalive)
      reject(error)
    })
    httpServer.once('listening', () => {
      const address = httpServer.address()
      const port = typeof address === 'object' && address ? address.port : options.port
      resolvePromise({
        port,
        url: `http://${host}:${port}/mcp`,
        stop: () =>
          new Promise<void>((done) => {
            clearInterval(keepalive)
            for (const transport of Object.values(transports)) {
              try {
                void transport.close()
              } catch {
                // Ignore already-closed transports.
              }
            }
            httpServer.closeAllConnections?.()
            httpServer.close(() => done())
          })
      })
    })
    httpServer.listen(options.port, host)
  })
}
