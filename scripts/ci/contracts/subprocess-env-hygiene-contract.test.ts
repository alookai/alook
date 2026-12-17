import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { sanitizeChildEnv } from "../../../src/shared/src/lib/child-env"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const GUARDED_ROOTS = ["src/daemon/src", "src/daemon/agent-driver/src", "src/app/src"] as const
const CHILD_METHODS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
const SANITIZERS = new Set(["sanitizeChildEnv", "scrubbedProbeEnv", "mergeEnvLayers"])
const EXPLICIT_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/daemon/src/cli/shell-environment.ts:readShellEnvironment:spawn:1":
    "shellEnvironmentCommand builds command.env from an explicit BASE_KEYS allowlist.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:1":
    "Windows Job Object PowerShell supervisor; inner runner replaces target env with caller-prepared opts.env.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:2":
    "Sanctioned POSIX agent CLI launcher; callers pass opts.env built via mergeEnvLayers(sanitizeChildEnv(...)) or scrubbedProbeEnv().",
}
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/
const SKIP_DIR_RE = /(?:^|\/)(?:__tests__|test|tests|testing)(?:\/|$)/
const toPosix = (p: string) => p.split(sep).join("/")

function listGuardedFiles(rootDir: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) { if (!SKIP_DIR_RE.test(toPosix(relative(rootDir, full)))) walk(full); continue }
      if (/\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts") && !TEST_FILE_RE.test(entry.name)) out.push(full)
    }
  }
  for (const guarded of GUARDED_ROOTS) walk(resolve(rootDir, guarded))
  return out.sort()
}

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur) || ts.isTypeAssertionExpression(cur)) cur = cur.expression
  return cur
}

function propName(name: ts.PropertyName): string | undefined {
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined
}

function enclosingFn(node: ts.Node): string {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text
    if (ts.isMethodDeclaration(cur) && cur.name) return propName(cur.name) ?? "<method>"
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
      if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) return cur.parent.name.text
      if (ts.isPropertyAssignment(cur.parent)) return propName(cur.parent.name) ?? "<property>"
    }
  }
  return "<module>"
}

function findLocalInit(fromNode: ts.Node, name: string): ts.Expression | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) return unwrap(decl.initializer)
      }
    }
  }
  return undefined
}

function isSanitizedEnv(expr: ts.Expression | undefined, fromNode: ts.Node, depth = 0): boolean {
  if (!expr || depth > 3) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) return SANITIZERS.has(u.expression.text)
  return ts.isIdentifier(u) ? isSanitizedEnv(findLocalInit(fromNode, u.text), fromNode, depth + 1) : false
}

function scanSubprocessEnvHygiene(
  files: ReadonlyArray<{ file: string; source: string }>,
  allowlist: Readonly<Record<string, string>> = EXPLICIT_ALLOWLIST,
) {
  const violations: string[] = []
  const matchedAllowlist = new Set<string>()
  let checkedCalls = 0

  for (const { file, source } of files) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const direct = new Map<string, string>()
    const namespaces = new Set<string>()
    for (const stmt of sf.statements) {
      if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
      if (stmt.moduleSpecifier.text !== "child_process" && stmt.moduleSpecifier.text !== "node:child_process") continue
      const clause = stmt.importClause
      if (!clause || clause.isTypeOnly) continue
      if (clause.name) namespaces.add(clause.name.text)
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text)
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          const imported = el.propertyName?.text ?? el.name.text
          if (!el.isTypeOnly && CHILD_METHODS.has(imported)) direct.set(el.name.text, imported)
        }
      }
    }
    if (direct.size === 0 && namespaces.size === 0) continue

    const resolveMethod = (expr: ts.Expression, callNode: ts.Node, depth = 0): string | undefined => {
      if (depth > 3) return undefined
      const u = unwrap(expr)
      if (ts.isIdentifier(u)) {
        const hit = direct.get(u.text)
        if (hit) return hit
        const init = findLocalInit(callNode, u.text)
        return init ? resolveMethod(init, callNode, depth + 1) : undefined
      }
      if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && namespaces.has(u.expression.text)) {
        return CHILD_METHODS.has(u.name.text) ? u.name.text : undefined
      }
      if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        return resolveMethod(u.right, callNode, depth + 1) ?? resolveMethod(u.left, callNode, depth + 1)
      }
      if (ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "promisify" && u.arguments[0]) {
        return resolveMethod(u.arguments[0], callNode, depth + 1)
      }
      return undefined
    }

    const collectDefaults = (node: ts.Node) => {
      if (ts.isParameter(node) && ts.isIdentifier(node.name) && node.initializer) {
        const m = resolveMethod(node.initializer, node)
        if (m) direct.set(node.name.text, m)
      }
      ts.forEachChild(node, collectDefaults)
    }
    collectDefaults(sf)

    const ordinals = new Map<string, number>()
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const method = resolveMethod(node.expression, node)
        if (method) {
          checkedCalls += 1
          const optsArg = method === "exec" || method === "execSync" ? node.arguments[1] : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
          const rawOpts = optsArg ? unwrap(optsArg) : undefined
          const optsObj = rawOpts && ts.isObjectLiteralExpression(rawOpts) ? rawOpts : (rawOpts && ts.isIdentifier(rawOpts) ? (() => { const i = findLocalInit(node, rawOpts.text); return i && ts.isObjectLiteralExpression(i) ? i : undefined })() : undefined)
          let envExpr: ts.Expression | undefined
          for (const prop of optsObj?.properties ?? []) {
            if (ts.isPropertyAssignment(prop) && propName(prop.name) === "env") envExpr = prop.initializer
            else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") envExpr = prop.name
          }
          if (!isSanitizedEnv(envExpr, node)) {
            const scope = `${file}:${enclosingFn(node)}:${method}`
            const key = `${scope}:${(ordinals.get(scope) ?? 0) + 1}`
            ordinals.set(scope, (ordinals.get(scope) ?? 0) + 1)
            if (Object.hasOwn(allowlist, key)) matchedAllowlist.add(key)
            else violations.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} (${key}) calls ${method} without sanitized env`)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return { scannedFiles: files.length, checkedCalls, violations, staleAllowlist: Object.keys(allowlist).filter((k) => !matchedAllowlist.has(k)).sort() }
}

describe("subprocess env hygiene static CI contract", () => {
  it("enforces sanitized env on every child_process call in daemon, agent-driver, and app with zero stale allowlist entries", () => {
    const files = listGuardedFiles(REPO_ROOT).map((abs) => ({ file: toPosix(relative(REPO_ROOT, abs)), source: readFileSync(abs, "utf8") }))
    const report = scanSubprocessEnvHygiene(files)
    expect(report.scannedFiles).toBeGreaterThan(50)
    expect(report.checkedCalls).toBeGreaterThanOrEqual(20)
    expect(report.violations).toEqual([])
    expect(report.staleAllowlist).toEqual([])
  })

  it("catches missing env, raw process.env spreads, fallback aliases, promisify, and stale allowlist entries", () => {
    const report = scanSubprocessEnvHygiene([{
      file: "src/daemon/src/bad.ts",
      source: [
        'import { spawn, execFile } from "node:child_process";',
        'import { promisify } from "node:util";',
        'const execFileAsync = promisify(execFile);',
        'export function leaky(deps: { spawnProcess?: typeof spawn }) {',
        '  spawn("chrome", ["--headless"], { stdio: "ignore" });',
        '  spawn("wrangler", ["dev"], { env: { ...process.env, NODE_ENV: "development" } });',
        '  const fn = deps.spawnProcess ?? spawn;',
        '  fn("npm", ["exec"], { env: process.env });',
        '  void execFileAsync("reg", ["query"], { encoding: "utf8" });',
        '}',
        'export function clean() {',
        '  const env = sanitizeChildEnv(process.env, { NODE_ENV: "development" });',
        '  spawn("ok-1", [], { env });',
        '  spawn("ok-2", [], { env: sanitizeChildEnv(process.env) });',
        '  const re = /foo/; re.exec("foo");',
        '}',
      ].join("\n"),
    }], { "src/daemon/src/stale.ts:oldFn:spawn:1": "obsolete" })
    expect(report.violations).toEqual([
      "src/daemon/src/bad.ts:5 (src/daemon/src/bad.ts:leaky:spawn:1) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:6 (src/daemon/src/bad.ts:leaky:spawn:2) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:8 (src/daemon/src/bad.ts:leaky:spawn:3) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:9 (src/daemon/src/bad.ts:leaky:execFile:1) calls execFile without sanitized env",
    ])
    expect(report.staleAllowlist).toEqual(["src/daemon/src/stale.ts:oldFn:spawn:1"])
  })

  it("live-executes sanitizeChildEnv verifying case-insensitive secret scrubbing, preservation, and explicit overrides", () => {
    expect(sanitizeChildEnv({
      ALOOK_MACHINE_KEY: "cmk_secret", alook_machine_key: "cmt_lower_secret",
      ALOOK_ACCESS_CODE: "access_secret", ALOOK_PROXY_TOKEN: "proxy_raw",
      ALOOK_PROXY_TOKEN_FILE: "/tmp/voucher", alook_proxy_token_extra: "extra_secret",
      ALOOK_LOCAL_BRIDGE_TOKEN_PATH: "/tmp/bridge.token", ALOOK_PAGE_SERVICE_KEY: "page_secret",
      npm_config_package: "@alook/daemon@latest", PATH: "/usr/bin", HOME: "/home/dev", ALOOK_DATA_DIR: "/home/dev/.alook",
    }, { NODE_ENV: "development" })).toEqual({ PATH: "/usr/bin", HOME: "/home/dev", ALOOK_DATA_DIR: "/home/dev/.alook", NODE_ENV: "development" })
  })
})
