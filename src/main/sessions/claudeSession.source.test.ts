import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

// claudeSession is in the start-up bundle. A static import of host code (or of a module the lazy
// host launcher also imports) makes Rollup inline it into index.js and the launcher chunk
// require("../index.js"). The PowerShell runner must stay a dynamically loaded chunk of its own.
const file = resolve('src/main/sessions/claudeSession.ts')
const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)

it('imports no host code statically and loads the Windows runner on demand', () => {
  const statics = source.statements
    .filter(ts.isImportDeclaration)
    .map((d) => (d.moduleSpecifier as ts.StringLiteral).text)
  expect(statics.filter((s) => s.includes('sessionhost') || s.endsWith('windowsPowerShell'))).toEqual([])
  const dynamics: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword)
      dynamics.push((node.arguments[0] as ts.StringLiteral).text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  expect(dynamics).toEqual(['./windowsPowerShell'])
})

it('keeps the runner outside the host folder, shared with the launcher', () => {
  const launcherSide = readFileSync(resolve('src/main/sessionhost/processIdentity.ts'), 'utf8')
  expect(launcherSide).toContain("from '../sessions/windowsPowerShell'")
  expect(launcherSide).not.toMatch(/powershell\.exe/i)
})
