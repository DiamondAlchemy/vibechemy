import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'

/**
 * AgentSetupService loads at boot on macOS and Linux. Import the Windows probe lazily inside the
 * win32 branch so those platforms can load the service independently.
 */
const WINDOWS_ONLY = /(^|\/)(programFinder|windowsAgentProbe|windowsCommand)$|(^|\/)sessionhost\/launch$/
const FILES = ['src/main/agents/AgentSetupService.ts', 'src/main/usage/kimiBin.ts', 'src/main/usage/adapters/codex.ts']

function imports(file: string): { static: string[]; typeOnly: string[]; dynamic: string[] } {
  const source = ts.createSourceFile(file, readFileSync(resolve(file), 'utf8'), ts.ScriptTarget.Latest, true)
  const out = { static: [] as string[], typeOnly: [] as string[], dynamic: [] as string[] }
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause
      const typeOnly =
        !!clause &&
        (clause.isTypeOnly ||
          (!clause.name &&
            !!clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.every((e) => e.isTypeOnly)))
      ;(typeOnly ? out.typeOnly : out.static).push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!node.isTypeOnly) out.static.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) out.dynamic.push(node.arguments[0].text)
      else if (ts.isIdentifier(node.expression) && node.expression.text === 'require')
        out.static.push(node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

describe('the Windows-only modules stay off the macOS boot path', () => {
  for (const file of FILES) {
    it(`${file} imports them only lazily`, () => {
      const found = imports(file)
      expect(found.static.filter((s) => WINDOWS_ONLY.test(s))).toEqual([])
      // The lazy import is really there (the test reads the right file and the right syntax).
      expect(found.dynamic.some((s) => WINDOWS_ONLY.test(s))).toBe(true)
    })
  }

  it('AgentSetupService takes only types from the Windows probe statically', () => {
    expect(imports(FILES[0]).typeOnly).toContain('./windowsAgentProbe')
  })

  it('the parser sees a static import when there is one', () => {
    expect(imports('src/main/agents/windowsAgentProbe.ts').static).toContain('./programFinder')
  })
})
