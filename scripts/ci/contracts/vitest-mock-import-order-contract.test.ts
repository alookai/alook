import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")

type BindingRef =
  | { kind: "import"; mod: string; pos: number; line: number }
  | { kind: "local"; pos: number; line: number }

function collectBindingNames(name: ts.BindingName, out: Set<string>) {
  if (ts.isIdentifier(name)) { out.add(name.text); return }
  for (const el of name.elements) if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
}

function isStaticString(expr: ts.Expression): string | undefined {
  const u = unwrap(expr)
  return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : undefined
}

function extractMockedModule(expr: ts.Expression): string | undefined {
  const u = unwrap(expr)
  const literal = isStaticString(u)
  if (literal !== undefined) return literal
  if (ts.isCallExpression(u) && u.expression.kind === ts.SyntaxKind.ImportKeyword && u.arguments.length >= 1) {
    return isStaticString(u.arguments[0]!)
  }
  return undefined
}

function isViHoistedCall(expr: ts.Expression | undefined): boolean {
  if (!expr) return false
  const u = unwrap(expr)
  if (!ts.isCallExpression(u)) return false
  const callee = unwrap(u.expression)
  return ts.isPropertyAccessExpression(callee) && callee.name.text === "hoisted"
    && ts.isIdentifier(unwrap(callee.expression)) && (unwrap(callee.expression) as ts.Identifier).text === "vi"
}

function isNonValueIdentifier(cur: ts.Identifier): boolean {
  const p = cur.parent
  return (ts.isPropertyAccessExpression(p) && p.name === cur)
    || (ts.isPropertyAssignment(p) && p.name === cur)
    || (ts.isParameter(p) && p.name === cur)
    || (ts.isVariableDeclaration(p) && p.name === cur)
    || (ts.isBindingElement(p) && p.name === cur)
    || ((ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)) && p.name === cur)
    || ((ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) && p.label === cur)
}

function collectEagerRefs(fn: ts.FunctionLikeDeclaration, tracked: ReadonlyMap<string, BindingRef>): Map<string, BindingRef> {
  const found = new Map<string, BindingRef>()
  const walkFn = (target: ts.FunctionLikeDeclaration, parentLocals: ReadonlySet<string>) => {
    const locals = new Set(parentLocals)
    for (const p of target.parameters) collectBindingNames(p.name, locals)
    if (target.body && ts.isBlock(target.body)) {
      for (const s of target.body.statements) {
        if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) collectBindingNames(d.name, locals)
        else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) locals.add(s.name.text)
      }
    }
    const walk = (cur: ts.Node) => {
      if (ts.isCallExpression(cur)) {
        const callee = unwrap(cur.expression)
        if (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee)) {
          walkFn(callee, locals)
          for (const arg of cur.arguments) walk(arg)
          return
        }
      }
      if (ts.isFunctionLike(cur) || ts.isTypeNode(cur)) return
      if (ts.isIdentifier(cur) && !isNonValueIdentifier(cur) && !locals.has(cur.text)) {
        const ref = tracked.get(cur.text)
        if (ref) found.set(cur.text, ref)
      }
      ts.forEachChild(cur, walk)
    }
    if (target.body) walk(target.body)
  }
  walkFn(fn, new Set())
  return found
}

function scanVitestMockImportOrder(files: ReadonlyArray<{ file: string; source: string }>): string[] {
  const violations: string[] = []
  for (const { file, source } of files) {
    if (!source.includes("vi.mock")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const valueImports: Array<{ mod: string; pos: number; line: number }> = []
    const tracked = new Map<string, BindingRef>()
    const topLevelFns = new Map<string, ts.FunctionLikeDeclaration>()

    for (const stmt of sf.statements) {
      const pos = stmt.getStart(sf)
      const line = sf.getLineAndCharacterOfPosition(pos).line + 1
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const mod = stmt.moduleSpecifier.text
        const clause = stmt.importClause
        if (!clause) { valueImports.push({ mod, pos, line }); continue }
        if (clause.isTypeOnly) continue
        const bindings: string[] = []
        if (clause.name) bindings.push(clause.name.text)
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) bindings.push(clause.namedBindings.name.text)
          else for (const el of clause.namedBindings.elements) if (!el.isTypeOnly) bindings.push(el.name.text)
        }
        if (bindings.length === 0) continue
        valueImports.push({ mod, pos, line })
        if (mod !== "vitest") for (const b of bindings) tracked.set(b, { kind: "import", mod, pos, line })
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        topLevelFns.set(stmt.name.text, stmt)
      } else if (ts.isClassDeclaration(stmt) && stmt.name) {
        tracked.set(stmt.name.text, { kind: "local", pos, line })
      } else if (ts.isVariableStatement(stmt)) {
        const isLexical = Boolean(stmt.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const init = unwrap(decl.initializer)
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) topLevelFns.set(decl.name.text, init)
          }
          if (!isLexical || isViHoistedCall(decl.initializer)) continue
          const names = new Set<string>()
          collectBindingNames(decl.name, names)
          for (const name of names) tracked.set(name, { kind: "local", pos, line })
        }
      }
    }

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2 && ts.isPropertyAccessExpression(unwrap(node.expression))) {
        const callee = unwrap(node.expression) as ts.PropertyAccessExpression
        const owner = unwrap(callee.expression)
        const mod = ts.isIdentifier(owner) && owner.text === "vi" && callee.name.text === "mock"
          ? extractMockedModule(node.arguments[0]!)
          : undefined
        if (mod !== undefined) {
          const mockPos = node.getStart(sf)
          const mockLine = sf.getLineAndCharacterOfPosition(mockPos).line + 1
          const factoryArg = unwrap(node.arguments[1]!)
          const modImports = valueImports.filter((imp) => imp.mod === mod)
          let factoryFn: ts.FunctionLikeDeclaration | undefined

          if (ts.isArrowFunction(factoryArg) || ts.isFunctionExpression(factoryArg)) {
            factoryFn = factoryArg
          } else if (ts.isIdentifier(factoryArg)) {
            const ref = tracked.get(factoryArg.text)
            if (ref?.kind === "local") {
              violations.push(`${file}:${mockLine} passes non-hoisted factory "${factoryArg.text}" (line ${ref.line}) to hoisted vi.mock("${mod}", ...)`)
            } else if (ref?.kind === "import") {
              for (const imp of modImports) {
                if (imp.pos < mockPos || imp.pos < ref.pos) {
                  violations.push(`${file}:${imp.line} imports "${mod}" before vi.mock("${mod}", ${factoryArg.text}) at line ${mockLine} or factory ${factoryArg.text} (${ref.mod}:${ref.line})`)
                }
              }
            }
            factoryFn = topLevelFns.get(factoryArg.text)
          }

          if (factoryFn) {
            const eagerRefs = collectEagerRefs(factoryFn, tracked)
            for (const imp of modImports) {
              const bad = [...eagerRefs.entries()]
                .filter(([, ref]) => ref.kind === "local" || imp.pos < mockPos || imp.pos < ref.pos)
                .map(([name, ref]) => ref.kind === "local" ? `${name} (non-hoisted local:${ref.line})` : `${name} (${ref.mod}:${ref.line})`)
                .sort()
              if (bad.length > 0) {
                violations.push(`${file}:${imp.line} imports "${mod}" with TDZ hazard against vi.mock("${mod}", ...) at line ${mockLine} eagerly referencing ${bad.join(", ")}`)
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return violations
}

describe("Vitest vi.mock helper-TDZ import-order contract", () => {
  it("flags pre-mock imports and all 4 bypass classes (A: post-mock before helper, B: import(), C: non-inline/local, D: IIFE)", () => {
    const violations = scanVitestMockImportOrder([
      { file: "s/pre.test.ts", source: 'import { vi } from "vitest"\nimport { h } from "./h"\nimport { q } from "m"\nvi.mock("m", () => h(q))\n' },
      { file: "s/bypass-a.test.ts", source: 'import { vi } from "vitest"\nvi.mock("m", () => h())\nimport { q } from "m"\nimport { h } from "./h"\n' },
      { file: "s/bypass-b.test.ts", source: 'import { vi } from "vitest"\nimport { h } from "./h"\nimport { q } from "./t"\nvi.mock(import("./t"), () => h())\n' },
      { file: "s/bypass-c.test.ts", source: 'import { vi } from "vitest"\nimport { q } from "./t"\nconst cfg = {}\nconst f1 = () => cfg\nfunction f2() { return cfg }\nvi.mock("./t", f1)\nvi.mock("./t", f2)\n' },
      { file: "s/bypass-d.test.ts", source: 'import { vi } from "vitest"\nimport { h } from "./h"\nimport { q } from "./t"\nvi.mock("./t", () => ({ v: (() => h())() }))\n' },
    ])
    expect(violations.some((v) => v.includes("s/pre.test.ts:3"))).toBe(true)
    expect(violations.some((v) => v.includes("s/bypass-a.test.ts:3"))).toBe(true)
    expect(violations.some((v) => v.includes("s/bypass-b.test.ts:3"))).toBe(true)
    expect(violations.some((v) => v.includes('passes non-hoisted factory "f1"'))).toBe(true)
    expect(violations.some((v) => v.includes("cfg (non-hoisted local:3)"))).toBe(true)
    expect(violations.some((v) => v.includes("s/bypass-d.test.ts:3") && v.includes("h (./h:2)"))).toBe(true)
  })

  it("allows post-mock imports after helper imports, vi.hoisted locals, type-only imports, deferred closures, and local shadows", () => {
    const source = `
import { vi } from "vitest"
import type { Q } from "m"
import { type T } from "./o"
import { h } from "./h"
import { Err } from "./e"
import { W } from "./w"
const hoisted = vi.hoisted(() => ({}))
vi.mock("m", () => h(hoisted))
vi.mock("./e", () => { class Err extends Error {} return { Err } })
vi.mock("./w", () => ({ W: () => h(hoisted) }))
import { q } from "m"
export type _U = Q | T
export { Err, W, q }
`
    expect(scanVitestMockImportOrder([{ file: "s/safe.test.ts", source }])).toEqual([])
  })

  it("enforces zero vi.mock helper-TDZ import-order hazards across the entire repository", () => {
    const files = walkRepoFiles(REPO_ROOT, ["src", "scripts", "tests"], (_rel, name) => TEST_FILE_RE.test(name))
    expect(files.length).toBeGreaterThan(50)
    expect(scanVitestMockImportOrder(files)).toEqual([])
  })
})
