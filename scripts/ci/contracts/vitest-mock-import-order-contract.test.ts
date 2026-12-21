import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scriptKindFor, TEST_FILE_RE, toPosix, unwrap } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SKIP_DIRS = new Set([
  "node_modules", "dist", "bundled", ".next", ".open-next", ".turbo", ".wrangler",
  ".render-deps", "storybook-static", "coverage", ".git", "gen", "target", "out",
])

function collectTestFiles(rootDir: string): Array<{ file: string; source: string }> {
  const out: Array<{ file: string; source: string }> = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(resolve(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !TEST_FILE_RE.test(entry.name)) continue
      const fullPath = resolve(dir, entry.name)
      const source = readFileSync(fullPath, "utf8")
      if (!source.includes("vi.mock")) continue
      out.push({ file: toPosix(relative(rootDir, fullPath)), source })
    }
  }
  for (const root of ["src", "scripts", "tests"]) walk(resolve(rootDir, root))
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

function collectBindingNames(name: ts.BindingName, out: Set<string>) {
  if (ts.isIdentifier(name)) {
    out.add(name.text)
    return
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
  }
}

function isStaticStringLiteral(expr: ts.Expression): string | undefined {
  const u = unwrap(expr)
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text
  return undefined
}

function scanVitestMockImportOrder(files: ReadonlyArray<{ file: string; source: string }>): string[] {
  const violations: string[] = []
  for (const { file, source } of files) {
    if (!source.includes("vi.mock")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const valueImports: Array<{ mod: string; pos: number; line: number }> = []
    const importedBindings = new Map<string, { mod: string; line: number }>()

    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
      const mod = stmt.moduleSpecifier.text
      const pos = stmt.getStart(sf)
      const line = sf.getLineAndCharacterOfPosition(pos).line + 1
      const clause = stmt.importClause
      if (!clause) {
        valueImports.push({ mod, pos, line })
        continue
      }
      if (clause.isTypeOnly) continue
      const bindings: string[] = []
      if (clause.name) bindings.push(clause.name.text)
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          bindings.push(clause.namedBindings.name.text)
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) bindings.push(el.name.text)
          }
        }
      }
      if (bindings.length === 0) continue
      valueImports.push({ mod, pos, line })
      if (mod !== "vitest") {
        for (const b of bindings) importedBindings.set(b, { mod, line })
      }
    }

    if (valueImports.length === 0 || importedBindings.size === 0) continue

    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node)
        && node.arguments.length >= 2
        && ts.isPropertyAccessExpression(unwrap(node.expression))
      ) {
        const callee = unwrap(node.expression) as ts.PropertyAccessExpression
        const owner = unwrap(callee.expression)
        const mod =
          ts.isIdentifier(owner) && owner.text === "vi" && callee.name.text === "mock"
            ? isStaticStringLiteral(node.arguments[0]!)
            : undefined
        if (mod !== undefined) {
          const mockPos = node.getStart(sf)
          const mockLine = sf.getLineAndCharacterOfPosition(mockPos).line + 1
          const importsAbove = valueImports.filter((imp) => imp.mod === mod && imp.pos < mockPos)
          const factory = unwrap(node.arguments[1]!)
          if (importsAbove.length > 0 && (ts.isArrowFunction(factory) || ts.isFunctionExpression(factory))) {
            const locals = new Set<string>()
            for (const p of factory.parameters) collectBindingNames(p.name, locals)
            if (ts.isBlock(factory.body)) {
              for (const stmt of factory.body.statements) {
                if (ts.isVariableStatement(stmt)) {
                  for (const d of stmt.declarationList.declarations) collectBindingNames(d.name, locals)
                } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
                  locals.add(stmt.name.text)
                }
              }
            }
            const eagerRefs = new Set<string>()
            const walkEager = (cur: ts.Node) => {
              if (
                ts.isArrowFunction(cur)
                || ts.isFunctionExpression(cur)
                || ts.isFunctionDeclaration(cur)
                || ts.isMethodDeclaration(cur)
                || ts.isConstructorDeclaration(cur)
                || ts.isGetAccessorDeclaration(cur)
                || ts.isSetAccessorDeclaration(cur)
                || ts.isTypeNode(cur)
              ) {
                return
              }
              if (ts.isIdentifier(cur)) {
                const p = cur.parent
                const isNonValueRef =
                  (ts.isPropertyAccessExpression(p) && p.name === cur)
                  || (ts.isPropertyAssignment(p) && p.name === cur)
                  || (ts.isParameter(p) && p.name === cur)
                  || (ts.isVariableDeclaration(p) && p.name === cur)
                  || (ts.isBindingElement(p) && p.name === cur)
                  || (ts.isClassDeclaration(p) && p.name === cur)
                  || (ts.isClassExpression(p) && p.name === cur)
                  || (ts.isLabeledStatement(p) && p.label === cur)
                  || (ts.isBreakOrContinueStatement(p) && p.label === cur)
                if (!isNonValueRef && !locals.has(cur.text)) {
                  const imported = importedBindings.get(cur.text)
                  if (imported) eagerRefs.add(`${cur.text} (${imported.mod}:${imported.line})`)
                }
              }
              ts.forEachChild(cur, walkEager)
            }
            walkEager(factory.body)
            if (eagerRefs.size > 0) {
              for (const imp of importsAbove) {
                violations.push(
                  `${file}:${imp.line} imports "${mod}" above vi.mock("${mod}", ...) at line ${mockLine} whose factory eagerly references ${[...eagerRefs].sort().join(", ")}`,
                )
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
  it("flags static value imports of mocked modules placed above vi.mock factories that eagerly call imported helpers", () => {
    const violations = scanVitestMockImportOrder([
      {
        file: "synthetic/bad.test.ts",
        source: `
import { vi } from "vitest"
import { mockSharedDbQueries } from "../route-test-helpers"
import { queries } from "@alook/shared/db"
const q = vi.hoisted(() => ({}))
vi.mock("@alook/shared/db", () => mockSharedDbQueries(q))
`,
      },
      {
        file: "synthetic/bad-side-effect.test.ts",
        source: `
import { vi } from "vitest"
import "@alook/shared/db"
import { mockSharedDbQueries } from "../route-test-helpers"
vi.mock("@alook/shared/db", () => mockSharedDbQueries({}))
`,
      },
    ])
    expect(violations).toHaveLength(2)
    expect(violations[0]).toContain('synthetic/bad.test.ts:4 imports "@alook/shared/db" above vi.mock("@alook/shared/db", ...) at line 6')
    expect(violations[0]).toContain("mockSharedDbQueries")
    expect(violations[1]).toContain('synthetic/bad-side-effect.test.ts:3 imports "@alook/shared/db"')
  })

  it("allows post-mock imports, type-only imports, deferred closures, and factory-local shadows", () => {
    const violations = scanVitestMockImportOrder([
      {
        file: "synthetic/safe.test.ts",
        source: `
import { vi } from "vitest"
import type { Queries } from "@alook/shared/db"
import { type HelperType } from "./other"
import { mockSharedDbQueries } from "../route-test-helpers"
import { FooError } from "./foo"
import { Widget } from "./widget"
vi.mock("@alook/shared/db", () => mockSharedDbQueries({}))
vi.mock("./foo", () => {
  class FooError extends Error {}
  return { FooError }
})
vi.mock("./widget", () => ({
  Widget: () => mockSharedDbQueries({}),
}))
import { queries } from "@alook/shared/db"
export type _Used = Queries | HelperType
export { FooError, Widget, queries }
`,
      },
    ])
    expect(violations).toEqual([])
  })

  it("enforces zero vi.mock helper-TDZ import-order hazards across the entire repository", () => {
    const files = collectTestFiles(REPO_ROOT)
    expect(files.length).toBeGreaterThan(50)
    expect(scanVitestMockImportOrder(files)).toEqual([])
  })
})
