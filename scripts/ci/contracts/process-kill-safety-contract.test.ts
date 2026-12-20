import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { enclosingFn, scriptKindFor, TEST_FILE_RE, toPosix, unwrap } from "./ast-scan-helpers"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const SKIP_DIRS = new Set([
  "node_modules", "dist", "bundled", ".next", ".open-next", ".turbo", ".wrangler",
  ".render-deps", "storybook-static", "coverage", ".git", "gen", "target", "out",
])
const SOURCE_FILE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/
const TEST_HELPER_PATH_RE =
  /(?:^|\/)(?:__tests__|test-utils|test-fixtures)(?:\/|$)|^(?:tests\/|src\/(?:[^/]+|daemon\/agent-driver|web\/blog|web\/auth)\/(?:src\/)?tests?\/)/
const TRANSIENT_PROBE_RE =
  /(?:^|\/)eslint-deprecation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-\d+-(?:bad|ok)(?:\.(?:config|test))?\.(?:ts|tsx|mjs)$/
const SELF_SIGNAL_ALLOWLIST: Readonly<Record<string, string>> = {
  "scripts/ci/runners/local-resource-guard.mjs:rethrowSignal:1": "Re-raises SIGINT/SIGTERM to process.pid after releasing local slot.",
  "scripts/ci/runners/run-turbo.mjs:runCli:1": "Forwards child termination signal to process.pid.",
  "scripts/ci/runners/run-web-lint.mjs:runCli:1": "Forwards ESLint shard termination signal to process.pid.",
}
const SPY_OWNERS = new Set(["vi", "vitest", "jest"])
const SAFE_SPY_MOCKS = new Set(["mockImplementation", "mockReturnValue"])

function collectRepoFiles(rootDir: string) {
  const spyScanFiles: Array<{ file: string; source: string }> = []
  const guardScanFiles: Array<{ file: string; source: string }> = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(resolve(dir, entry.name))
        continue
      }
      if (!entry.isFile() || !SOURCE_FILE_RE.test(entry.name) || entry.name.endsWith(".d.ts")) continue
      const rel = toPosix(relative(rootDir, resolve(dir, entry.name)))
      if (TRANSIENT_PROBE_RE.test(rel)) continue
      const isTest = TEST_FILE_RE.test(rel)
      const isHelper = TEST_HELPER_PATH_RE.test(rel)
      const isGuard = !isTest && (rel.startsWith("src/") || rel.startsWith("scripts/ci/"))
      if (!isTest && !isHelper && !isGuard) continue
      const source = readFileSync(resolve(dir, entry.name), "utf8")
      if (isTest || isHelper) spyScanFiles.push({ file: rel, source })
      if (isGuard) guardScanFiles.push({ file: rel, source })
    }
  }
  for (const root of ["src", "scripts", "tests"]) walk(resolve(rootDir, root))
  const byFile = (a: { file: string }, b: { file: string }) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  return { spyScanFiles: spyScanFiles.sort(byFile), guardScanFiles: guardScanFiles.sort(byFile) }
}

function isGlobalProcess(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isIdentifier(u)) return u.text === "process"
  if (!ts.isPropertyAccessExpression(u) || u.name.text !== "process") return false
  const owner = unwrap(u.expression)
  return ts.isIdentifier(owner) && (owner.text === "globalThis" || owner.text === "global")
}

const isKillLiteral = (expr: ts.Expression): boolean => {
  const u = unwrap(expr)
  return (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) && u.text === "kill"
}

function scanBareProcessKillSpies(files: ReadonlyArray<{ file: string; source: string }>) {
  const violations: string[] = []
  let checkedSpies = 0
  for (const { file, source } of files) {
    if (!source.includes("spyOn") || !source.includes("kill")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const callee = unwrap(node.expression)
        const isSpyOn =
          (ts.isIdentifier(callee) && callee.text === "spyOn")
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === "spyOn"
            && ts.isIdentifier(unwrap(callee.expression)) && SPY_OWNERS.has((unwrap(callee.expression) as ts.Identifier).text))
        if (isSpyOn && isGlobalProcess(node.arguments[0]!) && isKillLiteral(node.arguments[1]!)) {
          checkedSpies += 1
          let cur: ts.Node = node
          let mocked = false
          while (cur.parent) {
            if (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isNonNullExpression(cur.parent)) {
              cur = cur.parent
            } else if (
              ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur
              && cur.parent.parent && ts.isCallExpression(cur.parent.parent) && cur.parent.parent.expression === cur.parent
            ) {
              if (SAFE_SPY_MOCKS.has(cur.parent.name.text)) {
                mocked = true
                break
              }
              cur = cur.parent.parent
            } else break
          }
          if (!mocked) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            violations.push(`${file}:${line} uses spyOn(process, "kill") without .mockImplementation(...) or .mockReturnValue(...)`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { scannedFiles: files.length, checkedSpies, violations }
}

function isProcessShadowed(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur) && cur.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === "process")) return true
    if (ts.isBlock(cur) || ts.isSourceFile(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.pos >= node.pos) break
        if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === "process")) {
          return true
        }
      }
    }
  }
  return false
}

function globalProcessKillOwner(expr: ts.Expression): ts.Expression | undefined {
  const u = unwrap(expr)
  if (ts.isPropertyAccessExpression(u) && u.name.text === "kill" && isGlobalProcess(u.expression)) return u.expression
  if (ts.isElementAccessExpression(u) && u.argumentExpression && isKillLiteral(u.argumentExpression) && isGlobalProcess(u.expression)) {
    return u.expression
  }
  return undefined
}

function canonicalTarget(expr: ts.Expression): string | undefined {
  const u = unwrap(expr)
  if (ts.isPrefixUnaryExpression(u) && (u.operator === ts.SyntaxKind.MinusToken || u.operator === ts.SyntaxKind.PlusToken)) {
    return canonicalTarget(u.operand)
  }
  if (ts.isConditionalExpression(u)) {
    const t = canonicalTarget(u.whenTrue)
    return t && t === canonicalTarget(u.whenFalse) ? t : undefined
  }
  if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return canonicalTarget(u.left)
  }
  if (
    ts.isCallExpression(u)
    && ts.isIdentifier(unwrap(u.expression))
    && (unwrap(u.expression) as ts.Identifier).text === "Number"
    && u.arguments.length === 1
  ) {
    return canonicalTarget(u.arguments[0]!)
  }
  if (ts.isIdentifier(u)) return u.text
  if (ts.isPropertyAccessExpression(u)) {
    const base = canonicalTarget(u.expression)
    return base ? `${base}.${u.name.text}` : undefined
  }
  return undefined
}

function collectTargetKeys(pidArg: ts.Expression, fromNode: ts.Node): Set<string> {
  const primary = canonicalTarget(pidArg)
  const keys = new Set<string>(primary ? [primary] : [])
  if (!primary || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(primary)) return keys
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === primary && decl.initializer) {
          const alias = canonicalTarget(decl.initializer)
          if (alias) keys.add(alias)
        }
      }
    }
  }
  return keys
}

const isNum = (expr: ts.Expression, value: number) => ts.isNumericLiteral(unwrap(expr)) && Number((unwrap(expr) as ts.NumericLiteral).text) === value

function integerCheckTarget(expr: ts.Expression): string | undefined {
  const u = unwrap(expr)
  if (!ts.isCallExpression(u) || u.arguments.length !== 1) return undefined
  const callee = unwrap(u.expression)
  if (
    ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(unwrap(callee.expression))
    && (unwrap(callee.expression) as ts.Identifier).text === "Number"
    && (callee.name.text === "isSafeInteger" || callee.name.text === "isInteger")
  ) return canonicalTarget(u.arguments[0]!)
  return undefined
}

function gtOneTarget(expr: ts.Expression, valid: boolean): string | undefined {
  const u = unwrap(expr)
  if (!ts.isBinaryExpression(u)) return undefined
  const op = u.operatorToken.kind
  const [gt, lt, ge, le] = [
    ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanToken,
    ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.LessThanEqualsToken,
  ]
  if (valid) {
    if ((op === gt && isNum(u.right, 1)) || (op === ge && isNum(u.right, 2))) return canonicalTarget(u.left)
    if ((op === lt && isNum(u.left, 1)) || (op === le && isNum(u.left, 2))) return canonicalTarget(u.right)
  } else {
    if ((op === le && isNum(u.right, 1)) || (op === lt && isNum(u.right, 2))) return canonicalTarget(u.left)
    if ((op === ge && isNum(u.left, 1)) || (op === gt && isNum(u.left, 2))) return canonicalTarget(u.right)
  }
  return undefined
}

function flattenLogical(expr: ts.Expression, op: ts.SyntaxKind, out: ts.Expression[] = []): ts.Expression[] {
  const u = unwrap(expr)
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === op) {
    flattenLogical(u.left, op, out)
    flattenLogical(u.right, op, out)
  } else out.push(u)
  return out
}

function condMatchesPidGuard(expr: ts.Expression, targets: ReadonlySet<string>, validators: ReadonlySet<string>, valid: boolean): boolean {
  const u = unwrap(expr)
  if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) {
    return condMatchesPidGuard(u.operand, targets, validators, !valid)
  }
  const parts = flattenLogical(u, valid ? ts.SyntaxKind.AmpersandAmpersandToken : ts.SyntaxKind.BarBarToken)
  const intTargets = new Set<string>()
  const boundTargets = new Set<string>()
  for (const part of parts) {
    if (valid && ts.isCallExpression(part) && part.arguments.length >= 1) {
      const callee = unwrap(part.expression)
      const arg = canonicalTarget(part.arguments[0]!)
      if (ts.isIdentifier(callee) && validators.has(callee.text) && arg && targets.has(arg)) return true
    } else if (!valid && ts.isPrefixUnaryExpression(part) && part.operator === ts.SyntaxKind.ExclamationToken) {
      if (condMatchesPidGuard(part.operand, targets, validators, true)) return true
      const it = integerCheckTarget(part.operand)
      if (it && targets.has(it)) intTargets.add(it)
    }
    if (valid) {
      const it = integerCheckTarget(part)
      if (it && targets.has(it)) intTargets.add(it)
    }
    const bt = gtOneTarget(part, valid)
    if (bt && targets.has(bt)) boundTargets.add(bt)
  }
  return [...intTargets].some((t) => boundTargets.has(t))
}

function isValidPidValidatorFn(fn: ts.FunctionLikeDeclaration): boolean {
  const param = fn.parameters[0]
  if (!param || !ts.isIdentifier(param.name) || !fn.body) return false
  const targets = new Set([param.name.text])
  const none = new Set<string>()
  if (!ts.isBlock(fn.body)) return condMatchesPidGuard(fn.body, targets, none, true)
  return fn.body.statements.some((s) => ts.isReturnStatement(s) && s.expression && condMatchesPidGuard(s.expression, targets, none, true))
}

function collectLocalPidValidators(sf: ts.SourceFile): Set<string> {
  const out = new Set<string>()
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && isValidPidValidatorFn(node)) out.add(node.name.text)
    else if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      && isValidPidValidatorFn(node.initializer)
    ) out.add(node.name.text)
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

function collectImportedPidValidators(
  file: string,
  sf: ts.SourceFile,
  sourceByFile: ReadonlyMap<string, string>,
  cache: Map<string, Set<string>>,
): Set<string> {
  const imported = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.moduleSpecifier.text.startsWith(".")) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    const raw = toPosix(resolve("/", dirname(file), stmt.moduleSpecifier.text)).replace(/^\/+/, "")
    const base = raw.replace(/\.(?:[cm]?js|[cm]?ts)$/, "")
    const targetFile = [raw, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.mjs`, `${base}.js`].find((c) => sourceByFile.has(c))
    if (!targetFile) continue
    let found = cache.get(targetFile)
    if (!found) {
      found = collectLocalPidValidators(ts.createSourceFile(targetFile, sourceByFile.get(targetFile)!, ts.ScriptTarget.Latest, true, scriptKindFor(targetFile)))
      cache.set(targetFile, found)
    }
    for (const el of named.elements) {
      if (found.has(el.propertyName?.text ?? el.name.text)) imported.add(el.name.text)
    }
  }
  return imported
}

function alwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt) || ts.isContinueStatement(stmt) || ts.isBreakStatement(stmt)) return true
  return ts.isBlock(stmt) && stmt.statements.length > 0 && alwaysExits(stmt.statements[stmt.statements.length - 1]!)
}

function hasDominatingPidGuard(callNode: ts.CallExpression, targets: ReadonlySet<string>, validators: ReadonlySet<string>): boolean {
  if (targets.size === 0) return false
  let child: ts.Node = callNode
  for (let cur: ts.Node | undefined = callNode.parent; cur; child = cur, cur = cur.parent) {
    if (ts.isIfStatement(cur)) {
      if (cur.thenStatement === child && condMatchesPidGuard(cur.expression, targets, validators, true)) return true
      if (cur.elseStatement === child && condMatchesPidGuard(cur.expression, targets, validators, false)) return true
    } else if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && cur.right === child) {
      if (condMatchesPidGuard(cur.left, targets, validators, true)) return true
    } else if (ts.isConditionalExpression(cur)) {
      if (cur.whenTrue === child && condMatchesPidGuard(cur.condition, targets, validators, true)) return true
      if (cur.whenFalse === child && condMatchesPidGuard(cur.condition, targets, validators, false)) return true
    } else if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isCaseClause(cur) || ts.isDefaultClause(cur)) {
      for (const stmt of cur.statements) {
        if (stmt.pos >= child.pos) break
        if (
          ts.isIfStatement(stmt)
          && !stmt.elseStatement
          && alwaysExits(stmt.thenStatement)
          && condMatchesPidGuard(stmt.expression, targets, validators, false)
        ) {
          return true
        }
      }
    }
    if (ts.isFunctionLike(cur) || ts.isSourceFile(cur)) break
  }
  return false
}

function scanExternalProcessKillGuards(
  files: ReadonlyArray<{ file: string; source: string }>,
  selfSignalAllowlist: Readonly<Record<string, string>> = SELF_SIGNAL_ALLOWLIST,
) {
  const sourceByFile = new Map(files.map((e) => [e.file, e.source]))
  const cache = new Map<string, Set<string>>()
  const violations: string[] = []
  const matched = new Set<string>()
  let checkedCalls = 0

  for (const { file, source } of files) {
    if (!source.includes("kill")) continue
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    let validators: Set<string> | undefined
    const ordinals = new Map<string, number>()
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const owner = globalProcessKillOwner(node.expression)
        if (owner && !isProcessShadowed(owner)) {
          checkedCalls += 1
          const pidArg = node.arguments[0]
          const scope = `${file}:${enclosingFn(node)}`
          const ord = (ordinals.get(scope) ?? 0) + 1
          ordinals.set(scope, ord)
          const key = `${scope}:${ord}`
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          const isSelf = Boolean(pidArg && ts.isPropertyAccessExpression(unwrap(pidArg))
            && (unwrap(pidArg) as ts.PropertyAccessExpression).name.text === "pid"
            && isGlobalProcess((unwrap(pidArg) as ts.PropertyAccessExpression).expression))
          if (isSelf) {
            if (Object.hasOwn(selfSignalAllowlist, key)) matched.add(key)
            else violations.push(`${file}:${line} (${key}) calls process.kill(process.pid, ...) without an allowlist entry`)
          } else {
            validators ??= new Set([...collectLocalPidValidators(sf), ...collectImportedPidValidators(file, sf, sourceByFile, cache)])
            const targets = pidArg ? collectTargetKeys(pidArg, node) : new Set<string>()
            if (!hasDominatingPidGuard(node, targets, validators)) {
              violations.push(`${file}:${line} (${key}) calls process.kill(...) without a dominating integer + pid > 1 guard`)
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { scannedFiles: files.length, checkedCalls, violations, staleAllowlist: Object.keys(selfSignalAllowlist).filter((k) => !matched.has(k)).sort() }
}

describe("process.kill safety static CI contract", () => {
  it("forbids bare/*Once spyOn(process, \"kill\") in all tests/helpers and enforces dominating integer + pid > 1 guards", () => {
    const { spyScanFiles, guardScanFiles } = collectRepoFiles(REPO_ROOT)
    const spyReport = scanBareProcessKillSpies(spyScanFiles)
    expect(spyReport.scannedFiles).toBeGreaterThan(100)
    expect(spyReport.checkedSpies).toBeGreaterThanOrEqual(20)
    expect(spyReport.violations).toEqual([])
    const guardReport = scanExternalProcessKillGuards(guardScanFiles)
    expect(guardReport.scannedFiles).toBeGreaterThan(100)
    expect(guardReport.checkedCalls).toBeGreaterThanOrEqual(20)
    expect(guardReport.violations).toEqual([])
    expect(guardReport.staleAllowlist).toEqual([])
  })

  it("catches bare and *Once-only spyOn(process, \"kill\") across tests and test-utils while allowing persistent mocks", () => {
    const report = scanBareProcessKillSpies([{
      file: "src/daemon/src/test-utils/bad-helper.ts",
      source: [
        'const a = vi.spyOn(process, "kill");',
        "const b = vi.spyOn(process, 'kill').mockImplementationOnce(() => true);",
        'const c = spyOn(globalThis.process, `kill`).mockReturnValueOnce(true);',
        'const ok1 = vi.spyOn(process, "kill").mockImplementation(() => true);',
        'const ok2 = vi.spyOn(process, "kill").mockReturnValue(true);',
        'const ok3 = vi.spyOn(childProc, "kill");',
      ].join("\n"),
    }])
    expect(report.violations).toEqual([
      'src/daemon/src/test-utils/bad-helper.ts:1 uses spyOn(process, "kill") without .mockImplementation(...) or .mockReturnValue(...)',
      'src/daemon/src/test-utils/bad-helper.ts:2 uses spyOn(process, "kill") without .mockImplementation(...) or .mockReturnValue(...)',
      'src/daemon/src/test-utils/bad-helper.ts:3 uses spyOn(process, "kill") without .mockImplementation(...) or .mockReturnValue(...)',
    ])
  })

  it("rejects NaN, non-exiting, wrong-var, unrelated, optional-chain, bracket, and multiline process.kill bypasses", () => {
    const report = scanExternalProcessKillGuards(
      [
        {
          file: "src/daemon/src/pid-helper.ts",
          source: "export const isValidExternalPid = (pid: unknown): pid is number => typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1;",
        },
        {
          file: "src/daemon/src/sample.ts",
          source: [
            'import { isValidExternalPid } from "./pid-helper.js";',
            'export function unguarded(pid: number) { process.kill(-pid, "SIGTERM"); }',
            'export function nanBypass(pid: number) { if (pid <= 1) return; process.kill(pid, "SIGTERM"); }',
            'export function nonExiting(pid: number) { if (!Number.isSafeInteger(pid) || pid <= 1) { console.warn("bad"); } process.kill(pid, "SIGTERM"); }',
            'export function wrongVar(other: number, pid: number) { if (!Number.isSafeInteger(other) || other <= 1) return; process.kill(pid, "SIGTERM"); }',
            'export function unrelated(args: string[], pid: number) { if (args.length > 1) return; process.kill(pid, "SIGTERM"); }',
            'export function optBracket(pid: number) { process?.kill(pid, "SIGTERM"); process["kill"](pid, "SIGTERM"); }',
            "export function multiline(pid: number) {",
            "  process",
            '    .kill(pid, "SIGTERM");',
            "}",
            'export function safeDirect(pid: number) { if (!Number.isSafeInteger(pid) || pid <= 1) return; process.kill(-pid, "SIGTERM"); }',
            'export function safeHelper(pid: number) { if (!isValidExternalPid(pid)) return; process.kill(pid, "SIGTERM"); }',
            'export function safeBranch(pid: number) { if (Number.isSafeInteger(pid) && pid > 1) { process.kill(-pid, "SIGTERM"); } }',
            'export function shadowed(process: { kill: (sig: string) => void }) { process.kill("SIGTERM"); }',
            "export function unallowlistedSelf(sig: NodeJS.Signals) { process.kill(process.pid, sig); }",
          ].join("\n"),
        },
      ],
      { "src/daemon/src/stale.ts:oldFn:1": "obsolete" },
    )
    expect(report.violations).toEqual([
      "src/daemon/src/sample.ts:2 (src/daemon/src/sample.ts:unguarded:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:3 (src/daemon/src/sample.ts:nanBypass:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:4 (src/daemon/src/sample.ts:nonExiting:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:5 (src/daemon/src/sample.ts:wrongVar:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:6 (src/daemon/src/sample.ts:unrelated:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:7 (src/daemon/src/sample.ts:optBracket:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:7 (src/daemon/src/sample.ts:optBracket:2) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:9 (src/daemon/src/sample.ts:multiline:1) calls process.kill(...) without a dominating integer + pid > 1 guard",
      "src/daemon/src/sample.ts:16 (src/daemon/src/sample.ts:unallowlistedSelf:1) calls process.kill(process.pid, ...) without an allowlist entry",
    ])
    expect(report.staleAllowlist).toEqual(["src/daemon/src/stale.ts:oldFn:1"])
  })
})
