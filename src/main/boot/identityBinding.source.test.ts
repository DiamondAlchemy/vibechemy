import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { posix, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import ts from 'typescript'
import { resolveInstance } from './instancePlan'

// The actual top-level statements of index.ts from the instance plan through the socket binding,
// run with instrumented collaborators and the real resolveInstance.
const source = ts.createSourceFile(
  'index.ts',
  readFileSync(resolve('src/main/index.ts'), 'utf8'),
  ts.ScriptTarget.Latest,
  true
)
const statements = [...source.statements]
const first = statements.findIndex((s) => /\bresolveInstance\(/.test(s.getText(source)) && ts.isVariableStatement(s))
const last = statements.findIndex((s) => /^setTmuxSocket\(/.test(s.getText(source)))
const block = statements
  .slice(first, last + 1)
  .map((s) => s.getText(source))
  .join('\n')
const code = ts.transpileModule(block, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText

function boot(platform: NodeJS.Platform, packaged: boolean, env: NodeJS.ProcessEnv): string[] {
  const calls: string[] = []
  runInNewContext(code, {
    process: { platform, env },
    app: {
      isPackaged: packaged,
      getPath: (name: string) => (name === 'appData' ? '/AppData' : `/unexpected-${name}`),
      setPath: (name: string, value: string) => calls.push(`setPath ${name} ${value}`)
    },
    join: posix.join,
    resolveInstance,
    setTmuxSocket: (name: string) => calls.push(`socket ${name}`)
  })
  return calls
}

describe('index.ts binds the resolved identity to userData and the tmux socket', () => {
  it('finds the block it runs', () => {
    expect(first).toBeGreaterThanOrEqual(0)
    expect(last).toBeGreaterThan(first)
    expect(block).toContain("app.setPath('userData'")
  })

  const cases: Array<[NodeJS.Platform, boolean, NodeJS.ProcessEnv, string, string]> = [
    ['darwin', true, {}, 'vibechemy', 'vibechemy'],
    ['darwin', true, { MC_SESSION_BACKEND: 'host' }, 'vibechemy', 'vibechemy'],
    ['darwin', false, {}, 'vibechemy-dev', 'vibechemy-dev'],
    ['darwin', false, { MC_SESSION_BACKEND: 'host' }, 'vibechemy-dev-host', 'vibechemy-dev'],
    ['linux', false, { MC_SESSION_BACKEND: 'host' }, 'vibechemy-dev-host', 'vibechemy-dev'],
    ['win32', true, {}, 'vibechemy', 'vibechemy'],
    ['win32', false, { MC_SESSION_BACKEND: 'host' }, 'vibechemy-dev', 'vibechemy-dev']
  ]
  for (const [platform, packaged, env, folder, socket] of cases) {
    it(`${platform}, ${packaged ? 'packaged' : 'dev'}, MC_SESSION_BACKEND=${env.MC_SESSION_BACKEND ?? '(unset)'}`, () => {
      expect(boot(platform, packaged, env)).toEqual([`setPath userData /AppData/${folder}`, `socket ${socket}`])
    })
  }
})
