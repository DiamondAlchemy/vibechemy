import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'

const raw = readFileSync(resolve('src/main/index.ts'), 'utf8')
const source = ts.createSourceFile('index.ts', raw, ts.ScriptTarget.Latest, true)
const text = (node: ts.Node): string => node.getText(source)

function findAll<T extends ts.Node>(match: (node: ts.Node) => node is T): T[] {
  const found: T[] = []
  const visit = (node: ts.Node): void => {
    if (match(node)) found.push(node)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}
const callsTo = (name: string): ts.CallExpression[] =>
  findAll((n): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText(source) === name)

function enclosingIf(node: ts.Node): ts.IfStatement {
  let current: ts.Node = node
  while (!ts.isIfStatement(current) || text(current.expression) !== 'identity.isDev') current = current.parent
  return current
}

describe('index.ts dev instance lock', () => {
  it('takes the lock only on the dev identity, at the real per-user address, for the real backend', () => {
    const calls = callsTo('acquireDevInstanceLock')
    expect(calls).toHaveLength(1)
    expect(calls[0].arguments.map((a) => text(a).replace(/\s+/g, ' ').replace(/,? }$/, ' }'))).toEqual([
      '{ address: devInstanceLockAddress(process.platform), backend: backendKind }'
    ])
    expect(ts.isAwaitExpression(calls[0].parent)).toBe(true)
    expect(enclosingIf(calls[0]).elseStatement).toBeUndefined()
  })

  it('refuses on a held lock without probing, then checks the port behind the lock, and production does nothing', async () => {
    const guard = enclosingIf(callsTo('acquireDevInstanceLock')[0])
    const code = ts.transpileModule(`(async () => { ${text(guard)}\n return 'continued' })()`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const run = async (isDev: boolean, lockOk: boolean, portTaken: boolean): Promise<unknown[]> => {
      const calls: unknown[] = []
      const result = await runInNewContext(code, {
        identity: { isDev, mcpPort: 4881 },
        backendKind: 'tmux',
        process: { platform: 'darwin' },
        devInstanceLockAddress: (platform: string) => `lock:${platform}`,
        acquireDevInstanceLock: async (opts: unknown) => {
          calls.push(['lock', opts])
          return lockOk ? { ok: true, release: async () => {} } : { ok: false, reason: 'held', owner: null }
        },
        devInstanceRefusal: () => ({ title: 'lock refusal', message: '' }),
        isLoopbackPortTaken: async (port: number) => {
          calls.push(['port', port])
          return portTaken
        },
        devPortRefusal: (port: number, platform: string) => ({
          title: `port refusal ${port} ${platform}`,
          message: ''
        }),
        dialog: { showErrorBox: (title: string) => calls.push(['dialog', title]) },
        app: { quit: () => calls.push('quit') }
      })
      calls.push(result)
      return calls
    }
    const lock = ['lock', { address: 'lock:darwin', backend: 'tmux' }]
    expect(await run(true, false, false)).toEqual([lock, ['dialog', 'lock refusal'], 'quit', undefined])
    expect(await run(true, true, true)).toEqual([
      lock,
      ['port', 4881],
      ['dialog', 'port refusal 4881 darwin'],
      'quit',
      undefined
    ])
    expect(await run(true, true, false)).toEqual([lock, ['port', 4881], 'continued'])
    expect(await run(false, true, true)).toEqual(['continued'])
  })

  it('sits right after the single-instance lock check, ahead of every other boot step', () => {
    const guard = enclosingIf(callsTo('acquireDevInstanceLock')[0])
    const statements = (guard.parent as ts.Block).statements
    expect(statements.indexOf(guard)).toBe(1)
    expect(text(statements[0])).toMatch(/^if \(!gotSingleInstanceLock\)/)
  })

  it('comes before every token load, client-config writer, host wiring and the control-plane listen', () => {
    const guardEnd = enclosingIf(callsTo('acquireDevInstanceLock')[0]).getEnd()
    for (const name of [
      'loadOrCreateToken',
      'writeOrchestratorConfig',
      'writeOpencodeOrchestratorConfig',
      'writeGrokOrchestratorHome',
      'wireSessionBackend',
      'startMcpServer'
    ]) {
      const calls = callsTo(name)
      expect(calls.length, name).toBeGreaterThan(0)
      for (const call of calls) expect(call.getStart(source), name).toBeGreaterThan(guardEnd)
    }
  })

  it('probes the control-plane port in that guard only', () => {
    const probes = callsTo('isLoopbackPortTaken')
    expect(probes).toHaveLength(1)
    expect(enclosingIf(probes[0])).toBe(enclosingIf(callsTo('acquireDevInstanceLock')[0]))
    expect(raw).not.toMatch(/devPortGuard/)
  })
})
