import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { HostRecoveryQuit } from './hostRecovery'

const source = ts.createSourceFile(
  'index.ts',
  readFileSync(resolve('src/main/index.ts'), 'utf8'),
  ts.ScriptTarget.Latest,
  true
)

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

const text = (node: ts.Node | undefined): string | undefined => node?.getText(source)

describe('index.ts boot wiring', () => {
  it('resolves the instance from the real platform, the real packaged flag and the real environment', () => {
    const calls = callsTo('resolveInstance')
    expect(calls).toHaveLength(1)
    expect(calls[0].arguments.map((a) => text(a))).toEqual(['process.platform', 'app.isPackaged', 'process.env'])
    const decl = calls[0].parent
    expect(ts.isVariableDeclaration(decl) && text(decl.name)).toBe('{ identity, backend: backendKind }')
  })

  it('wires the backend chosen by that plan with the real identity, and awaits it into viewerFactory', () => {
    const calls = callsTo('wireSessionBackend')
    expect(calls).toHaveLength(1)
    const [arg] = calls[0].arguments
    expect(arg && ts.isObjectLiteralExpression(arg)).toBe(true)
    const props = Object.fromEntries((arg as ts.ObjectLiteralExpression).properties.map((p) => [text(p.name), text(p)]))
    const { chooseRecovery, onHostControl, ...rest } = props
    expect(rest).toEqual({
      kind: 'kind: backendKind',
      userDataDir: "userDataDir: app.getPath('userData')",
      mainDir: 'mainDir: __dirname',
      socket: 'socket: identity.tmuxSocket',
      setSessionBackend: 'setSessionBackend',
      recoveryEnv: 'recoveryEnv: process.env',
      log: 'log: bootLog'
    })
    expect(chooseRecovery).toMatch(/^chooseRecovery: \(refusal\) =>/)
    expect(onHostControl).toMatch(/^onHostControl: \(control\) =>/)
    const awaited = calls[0].parent
    expect(ts.isAwaitExpression(awaited)).toBe(true)
    const assign = awaited.parent
    expect(ts.isBinaryExpression(assign) && text(assign.left)).toBe('viewerFactory')
  })

  it("answers a host refusal from the real environment, the session host log and the dialog's choice", async () => {
    const [wire] = callsTo('wireSessionBackend')
    const prop = (wire.arguments[0] as ts.ObjectLiteralExpression).properties.find(
      (p) => text(p.name) === 'chooseRecovery'
    ) as ts.PropertyAssignment
    const code = ts.transpileModule(`(${text(prop.initializer)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const calls: unknown[] = []
    const env = { MC_SESSION_HOST_RECOVERY: 'quarantine' }
    const refusal = { code: 'host-unreachable', message: 'm', recordPath: '/r' }
    const choose = runInNewContext(code, {
      process: { env },
      join: (...parts: string[]) => parts.join('/'),
      app: { getPath: (name: string) => `/data/${name}` },
      dialog: {
        showMessageBox: async (box: unknown) => {
          calls.push(['box', box])
          return { response: 1 }
        },
        showErrorBox: () => calls.push('error box')
      },
      chooseHostRecovery: async (
        given: unknown,
        options: { env: unknown; logPath: string; ask: (box: unknown) => Promise<number> }
      ) => {
        calls.push(['choose', given, options.env === env, options.logPath])
        calls.push(['answer', await options.ask('the box')])
        return 'quarantine'
      }
    })
    expect(await choose(refusal)).toBe('quarantine')
    expect(calls).toEqual([
      ['choose', refusal, true, '/data/userData/session-host/host.log'],
      ['box', 'the box'],
      ['answer', 1]
    ])
  })

  it('gives the wiring the persistent boot logger, created before it from <userData>/boot.log', () => {
    const decls = findAll(
      (n): n is ts.VariableDeclaration => ts.isVariableDeclaration(n) && n.name.getText(source) === 'bootLog'
    )
    expect(decls).toHaveLength(1)
    expect(text(decls[0].initializer)).toBe("createBootLogger(join(app.getPath('userData'), 'boot.log'))")
    const [wire] = callsTo('wireSessionBackend')
    expect(decls[0].getStart(source)).toBeLessThan(wire.getStart(source))
  })

  it('hands that viewer factory to the PtyBridge', () => {
    const bridges = findAll(
      (n): n is ts.NewExpression => ts.isNewExpression(n) && n.expression.getText(source) === 'PtyBridge'
    )
    expect(bridges).toHaveLength(1)
    const args = bridges[0].arguments ?? []
    expect(text(args[args.length - 1])).toBe('viewerFactory')
  })

  it('gates boot on the active backend being reachable, on tmux and on the host alike', async () => {
    const gates = findAll(
      (n): n is ts.IfStatement => ts.isIfStatement(n) && /\bhasTmux\(\)/.test(n.expression.getText(source))
    )
    expect(gates).toHaveLength(1)
    expect(text(gates[0].expression)).toBe('!(await hasTmux())')
    const code = ts.transpileModule(`(async () => { ${text(gates[0])}\n return 'continued' })()`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const run = async (backendKind: 'tmux' | 'host', available: boolean): Promise<unknown[]> => {
      const calls: unknown[] = []
      const result = await runInNewContext(code, {
        backendKind,
        hasTmux: async () => available,
        dialog: { showErrorBox: (title: string) => calls.push(`dialog ${title}`) },
        app: { quit: () => calls.push('quit') }
      })
      calls.push(result)
      return calls
    }
    expect(await run('tmux', false)).toEqual(['dialog tmux required', 'quit', undefined])
    expect(await run('host', false)).toEqual(['dialog Session host unavailable', 'quit', undefined])
    expect(await run('tmux', true)).toEqual(['continued'])
    expect(await run('host', true)).toEqual(['continued'])
  })

  it("shows the launcher's reason, a retry line and the log in its error dialog, never advice to stop a pid, and nothing after an explicit quit", async () => {
    const [wire] = callsTo('wireSessionBackend')
    let node: ts.Node = wire
    while (!ts.isTryStatement(node)) node = node.parent
    const clause = (node as ts.TryStatement).catchClause!
    const code = ts.transpileModule(`((${text(clause.variableDeclaration)}) => ${text(clause.block)})(reasonError)`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 }
    }).outputText
    const reason =
      'Session host PID 4242 could not be reached. Its sessions may still be running. Session state and token preserved.'
    const run = (reasonError: Error): string[] => {
      const calls: string[] = []
      runInNewContext(code, {
        reasonError,
        Error,
        String,
        HostRecoveryQuit,
        join: (...parts: string[]) => parts.join('/'),
        dialog: { showErrorBox: (title: string, body: string) => calls.push(title, body) },
        app: { getPath: (name: string) => `/data/${name}`, quit: () => calls.push('quit') }
      })
      return calls
    }
    expect(run(new HostRecoveryQuit())).toEqual(['quit'])
    const calls = run(new Error(reason))
    expect(calls).toEqual([
      'Session host unavailable',
      `Vibechemy could not connect to or start its terminal session host.\n\n${reason}\n\nRelaunch Vibechemy to retry.\n\nLog: /data/userData/session-host/host.log`,
      'quit'
    ])
    expect(calls[1].replace(reason, '')).not.toMatch(/\bstop\b|\bkill\b|\bPID\b/i)
  })

  it('builds the application menu through buildAppMenuTemplate with the real platform and backendKind', () => {
    const calls = callsTo('buildAppMenuTemplate')
    expect(calls).toHaveLength(1)
    const [arg] = calls[0].arguments
    expect(arg && ts.isObjectLiteralExpression(arg)).toBe(true)
    const props = Object.fromEntries((arg as ts.ObjectLiteralExpression).properties.map((p) => [text(p.name), text(p)]))
    expect(props.platform).toBe('platform: process.platform')
    expect(props.backendKind).toBe('backendKind')
    expect(props.onQuitAndCloseAllPanes).toMatch(/^onQuitAndCloseAllPanes: \(\) =>/)
  })

  it('imports no host-only module statically', () => {
    const specifiers = source.statements
      .filter(ts.isImportDeclaration)
      .map((d) => (d.moduleSpecifier as ts.StringLiteral).text)
    expect(specifiers.filter((s) => /sessionhost|hostTmuxApi|hostViewerPty|shared\/sessionhost/.test(s))).toEqual([])
  })
})
