import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { lineOf, propName, scriptKindFor, TEST_FILE_RE, unwrap, walkRepoFiles } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const FORBIDDEN_TIMERS = new Set(["setImmediate", "clearImmediate"])
const IDB_MODULE_RE = new RegExp(
  "^(?:fake-indexeddb(?:/.*)?|idb-keyval(?:/.*)?)$|"
  + "(?:^|/)(?:query-persister|application-query-persister|query-cache-store)(?:\\.[cm]?[jt]sx?)?$",
)
const IDB_IDENTIFIERS = new Set([
  "indexedDB",
  "IDBFactory",
  "FDBFactory",
  "clearAllPersistedCaches",
  "clearPersistedCache",
  "createIdbPersister",
])

function staticString(expr: ts.Expression): string | undefined {
  const inner = unwrap(expr)
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ? inner.text : undefined
}

function isNonValueIdent(ident: ts.Identifier): boolean {
  const p = ident.parent
  return (ts.isPropertyAssignment(p) && p.name === ident)
    || (ts.isParameter(p) && p.name === ident)
    || (ts.isVariableDeclaration(p) && p.name === ident)
    || (ts.isBindingElement(p) && p.name === ident)
    || (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p))
}

function isPartialIdbMock(call: ts.CallExpression): boolean {
  const callee = unwrap(call.expression)
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "mock" || call.arguments.length < 2) {
    return false
  }
  const mod = staticString(call.arguments[0]!)
  if (!mod || !IDB_MODULE_RE.test(mod)) return false
  const factory = unwrap(call.arguments[1]!)
  if (!ts.isArrowFunction(factory) && !ts.isFunctionExpression(factory)) return false
  return factory.parameters.length >= 1
}

function usesIndexedDb(sf: ts.SourceFile): boolean {
  let found = false
  const visit = (node: ts.Node) => {
    if (found || ts.isTypeNode(node)) return
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) {
      if (IDB_MODULE_RE.test(node.moduleSpecifier.text)) {
        found = true
        return
      }
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrap(node.expression)
      const isDynImport = callee.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(callee) && callee.text === "require"
      if (isDynImport || isRequire) {
        const mod = staticString(node.arguments[0]!)
        if (mod && IDB_MODULE_RE.test(mod)) {
          found = true
          return
        }
      } else if (isPartialIdbMock(node)) {
        found = true
        return
      }
    } else if (ts.isPropertyAccessExpression(node) && IDB_IDENTIFIERS.has(node.name.text)) {
      found = true
      return
    } else if (ts.isIdentifier(node) && IDB_IDENTIFIERS.has(node.text) && !isNonValueIdent(node)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function collectConstInits(sf: ts.SourceFile): Map<string, ts.Expression | null> {
  const map = new Map<string, ts.Expression | null>()
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.Const)) {
      for (const decl of node.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          map.set(decl.name.text, map.has(decl.name.text) ? null : decl.initializer)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return map
}

function collectUseFakeTimerAliases(sf: ts.SourceFile): Set<string> {
  const viNames = new Set<string>(["vi"])
  const fnNames = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue
    if (!ts.isStringLiteral(stmt.moduleSpecifier) || stmt.moduleSpecifier.text !== "vitest") continue
    const named = stmt.importClause?.namedBindings
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        if (!el.isTypeOnly && (el.propertyName?.text ?? el.name.text) === "vi") viNames.add(el.name.text)
      }
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrap(node.initializer)
      if (ts.isIdentifier(node.name)) {
        if (ts.isIdentifier(init) && viNames.has(init.text)) {
          viNames.add(node.name.text)
        } else if (ts.isPropertyAccessExpression(init) && init.name.text === "useFakeTimers") {
          fnNames.add(node.name.text)
        } else if (
          ts.isElementAccessExpression(init)
          && staticString(init.argumentExpression) === "useFakeTimers"
        ) {
          fnNames.add(node.name.text)
        }
      } else if (ts.isObjectBindingPattern(node.name) && ts.isIdentifier(init) && viNames.has(init.text)) {
        for (const el of node.name.elements) {
          const orig = el.propertyName
            ? propName(el.propertyName)
            : ts.isIdentifier(el.name) ? el.name.text : undefined
          if (orig === "useFakeTimers" && ts.isIdentifier(el.name)) fnNames.add(el.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return fnNames
}

function isUseFakeTimersCall(expr: ts.Expression, fnNames: ReadonlySet<string>): boolean {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) return fnNames.has(inner.text)
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text === "useFakeTimers"
  if (ts.isElementAccessExpression(inner)) return staticString(inner.argumentExpression) === "useFakeTimers"
  return false
}

function resolveStringArray(
  expr: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression | null>,
  seen = new Set<string>(),
): string[] | null {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) {
    if (seen.has(inner.text)) return null
    const init = consts.get(inner.text)
    if (!init) return null
    return resolveStringArray(init, consts, new Set([...seen, inner.text]))
  }
  if (!ts.isArrayLiteralExpression(inner)) return null
  const out: string[] = []
  for (const el of inner.elements) {
    if (ts.isSpreadElement(el)) {
      const spread = resolveStringArray(el.expression, consts, seen)
      if (!spread) return null
      out.push(...spread)
    } else {
      const text = staticString(el)
      if (text === undefined) return null
      out.push(text)
    }
  }
  return out
}

type ToFakeLookup =
  | { state: "found"; value: ts.Expression }
  | { state: "missing" }
  | { state: "unknown" }

function resolveToFakeExpr(
  expr: ts.Expression,
  consts: ReadonlyMap<string, ts.Expression | null>,
  seen = new Set<string>(),
): ToFakeLookup {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) {
    if (seen.has(inner.text)) return { state: "unknown" }
    const init = consts.get(inner.text)
    if (!init) return { state: "unknown" }
    return resolveToFakeExpr(init, consts, new Set([...seen, inner.text]))
  }
  if (!ts.isObjectLiteralExpression(inner)) return { state: "unknown" }
  let result: ToFakeLookup = { state: "missing" }
  for (const prop of inner.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const nested = resolveToFakeExpr(prop.expression, consts, seen)
      if (nested.state === "unknown") return { state: "unknown" }
      if (nested.state === "found") result = nested
    } else if (ts.isPropertyAssignment(prop) && propName(prop.name) === "toFake") {
      result = { state: "found", value: prop.initializer }
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "toFake") {
      result = { state: "found", value: prop.name }
    }
  }
  return result
}

function inspectUseFakeTimersCall(
  call: ts.CallExpression,
  consts: ReadonlyMap<string, ts.Expression | null>,
): string | null {
  if (call.arguments.length === 0) {
    return "bare useFakeTimers() fakes setImmediate and can deadlock fake-indexeddb; specify explicit toFake"
  }
  const toFake = resolveToFakeExpr(call.arguments[0]!, consts)
  if (toFake.state === "missing") {
    return "useFakeTimers(options) omits toFake (which fakes setImmediate by default); specify explicit toFake"
  }
  if (toFake.state === "unknown") {
    return "useFakeTimers(options) must pass a statically verifiable options object with explicit toFake"
  }
  const timers = resolveStringArray(toFake.value, consts)
  if (!timers) {
    return "useFakeTimers({ toFake }) must use a statically verifiable string array omitting setImmediate"
  }
  const forbidden = timers.filter((name) => FORBIDDEN_TIMERS.has(name))
  if (forbidden.length > 0) {
    return `useFakeTimers({ toFake }) must not fake ${forbidden.join(", ")} in IDB-backed tests`
  }
  return null
}

function scanIdbFakeTimers(files: ReadonlyArray<{ file: string; source: string }>): string[] {
  const violations: string[] = []
  for (const { file, source } of files) {
    if (!source.includes("useFakeTimers")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    if (!usesIndexedDb(sf)) continue
    const consts = collectConstInits(sf)
    const fnNames = collectUseFakeTimerAliases(sf)
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && isUseFakeTimersCall(node.expression, fnNames)) {
        const error = inspectUseFakeTimersCall(node, consts)
        if (error) violations.push(`${file}:${lineOf(sf, node)} ${error}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return violations
}

describe("Vitest fake timers + fake-indexeddb contract", () => {
  it("flags bare calls, missing toFake, and setImmediate/clearImmediate in IDB tests", () => {
    const violations = scanIdbFakeTimers([
      { file: "s/bare.test.ts", source: 'import "fake-indexeddb/auto"\nvi.useFakeTimers()\n' },
      {
        file: "s/no-tofake.test.ts",
        source: 'import { clearAllPersistedCaches } from "@/lib/query-persister"\n'
          + "vi.useFakeTimers({ shouldAdvanceTime: true })\nvoid clearAllPersistedCaches\n",
      },
      {
        file: "s/set-imm.test.ts",
        source: 'const db = globalThis.indexedDB\n'
          + 'vi.useFakeTimers({ toFake: ["setTimeout", "setImmediate"] })\nvoid db\n',
      },
      {
        file: "s/const-spread.test.ts",
        source: 'import "fake-indexeddb/auto"\nconst T = ["setTimeout", "clearImmediate"] as const\n'
          + "vi.useFakeTimers({ toFake: [...T] })\n",
      },
    ])
    expect(violations).toHaveLength(4)
    expect(violations[0]).toContain("s/bare.test.ts:2 bare useFakeTimers()")
    expect(violations[1]).toContain("s/no-tofake.test.ts:2 useFakeTimers(options) omits toFake")
    expect(violations[2]).toContain("s/set-imm.test.ts:2")
    expect(violations[3]).toContain("s/const-spread.test.ts:3")
  })

  it("flags aliased vi, partial IDB mocks, shadowed consts, and dynamic options", () => {
    const violations = scanIdbFakeTimers([
      {
        file: "s/alias.test.ts",
        source: 'import { vi as v } from "vitest"\nimport "fake-indexeddb/auto"\n'
          + "const { useFakeTimers: fake } = v\nfake()\n",
      },
      {
        file: "s/partial-mock.test.ts",
        source: 'vi.mock("@/lib/query-persister", async (orig) => ({ ...(await orig()) }))\nvi.useFakeTimers()\n',
      },
      {
        file: "s/shadowed-const.test.ts",
        source: 'import "fake-indexeddb/auto"\n'
          + 'const a = () => { const T = ["Date"]; vi.useFakeTimers({ toFake: T }) }\n'
          + 'const b = () => { const T = ["setImmediate"]; vi.useFakeTimers({ toFake: T }) }\nvoid a; void b\n',
      },
      { file: "s/dynamic.test.ts", source: 'import "fake-indexeddb/auto"\nvi["useFakeTimers"](getOpts())\n' },
    ])
    expect(violations).toHaveLength(5)
    expect(violations[0]).toContain("s/alias.test.ts:4 bare useFakeTimers()")
    expect(violations[1]).toContain("s/partial-mock.test.ts:2 bare useFakeTimers()")
    expect(violations[2]).toContain("s/shadowed-const.test.ts:2")
    expect(violations[3]).toContain("s/shadowed-const.test.ts:3")
    expect(violations[4]).toContain("s/dynamic.test.ts:2")
  })

  it("allows explicit toFake omitting setImmediate and allows bare calls in non-IDB tests", () => {
    const safeIdb = [
      'import "fake-indexeddb/auto"',
      'const SAFE = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const',
      "const OPTS = { shouldAdvanceTime: true, toFake: [...SAFE] }",
      'vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })',
      "vi.useFakeTimers({ ...OPTS })",
    ].join("\n")
    const nonIdb = 'import type { FDBFactory } from "fake-indexeddb"\nvi.useFakeTimers()\nexport type _T = FDBFactory\n'
    const stubMock = [
      'vi.mock("@/lib/query-persister", () => ({ clearAllPersistedCaches: vi.fn() }))',
      "vi.useFakeTimers()",
    ].join("\n")
    expect(scanIdbFakeTimers([
      { file: "s/safe-idb.test.ts", source: safeIdb },
      { file: "s/non-idb.test.ts", source: nonIdb },
      { file: "s/stub-mock.test.ts", source: stubMock },
    ])).toEqual([])
  })

  it("enforces zero unsafe fake-timer calls in IDB-backed tests across the repository", () => {
    const files = walkRepoFiles(REPO_ROOT, ["src", "scripts", "tests"], (_rel, name) => TEST_FILE_RE.test(name))
    expect(files.length).toBeGreaterThan(50)
    expect(scanIdbFakeTimers(files)).toEqual([])
  })
})
