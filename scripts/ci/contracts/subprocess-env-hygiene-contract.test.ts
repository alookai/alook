import { readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { scrubAgentSpawnEnv, scrubbedProbeEnv } from "../../../src/daemon/agent-driver/src/internal/probe"
import { sanitizeChildEnv } from "../../../src/shared/src/lib/child-env"

const REPO_ROOT = resolve(import.meta.dirname, "../../..")
const GUARDED_ROOTS = ["src/daemon/src", "src/daemon/agent-driver/src", "src/app/src"] as const
const CHILD_METHODS = new Set(["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"])
const SANITIZERS = new Set(["sanitizeChildEnv", "scrubbedProbeEnv"])
const EXPLICIT_ALLOWLIST: Readonly<Record<string, string>> = {
  "src/daemon/src/cli/shell-environment.ts:readShellEnvironment:spawn:1":
    "shellEnvironmentCommand builds command.env from an explicit BASE_KEYS allowlist.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:1":
    "Windows Job Object PowerShell supervisor; scrubs supervisor base via scrubbedProbeEnv and target env via scrubAgentSpawnEnv.",
  "src/daemon/agent-driver/src/internal/kill-tree.ts:spawnAgentProcess:spawn:2":
    "Sanctioned POSIX agent CLI launcher; scrubs opts.env / omitted fallback via scrubAgentSpawnEnv.",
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
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)) return name.expression.text
  return undefined
}

function isChildProcessModuleLoad(expr: ts.Expression): boolean {
  const u = unwrap(expr)
  if (ts.isAwaitExpression(u)) return isChildProcessModuleLoad(u.expression)
  if (!ts.isCallExpression(u) || u.arguments.length !== 1 || !ts.isStringLiteral(u.arguments[0]!)) return false
  const mod = u.arguments[0]!.text
  if (mod !== "child_process" && mod !== "node:child_process") return false
  return u.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(u.expression) && u.expression.text === "require")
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

function findScopedBinding(fromNode: ts.Node, name: string): { expr?: ts.Expression; childMethod?: string } | undefined {
  for (let cur: ts.Node | undefined = fromNode.parent; cur; cur = cur.parent) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === name) return param.initializer ? { expr: unwrap(param.initializer) } : {}
        if (ts.isObjectBindingPattern(param.name)) {
          for (const el of param.name.elements) {
            if (ts.isIdentifier(el.name) && el.name.text === name) return el.initializer ? { expr: unwrap(el.initializer) } : {}
          }
        }
      }
    }
    if (!ts.isBlock(cur) && !ts.isSourceFile(cur)) continue
    for (const stmt of cur.statements) {
      if (stmt.pos >= fromNode.pos) break
      if (!ts.isVariableStatement(stmt)) continue
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) return decl.initializer ? { expr: unwrap(decl.initializer) } : {}
        if (ts.isObjectBindingPattern(decl.name)) {
          for (const el of decl.name.elements) {
            if (!ts.isIdentifier(el.name) || el.name.text !== name) continue
            if (decl.initializer && isChildProcessModuleLoad(decl.initializer)) {
              const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              if (CHILD_METHODS.has(imported)) return { childMethod: imported }
            }
            return el.initializer ? { expr: unwrap(el.initializer) } : {}
          }
        }
      }
    }
  }
  return undefined
}

function isSanitizedEnv(expr: ts.Expression | undefined, fromNode: ts.Node, depth = 0): boolean {
  if (!expr || depth > 3) return false
  const u = unwrap(expr)
  if (ts.isCallExpression(u) && ts.isIdentifier(u.expression)) return SANITIZERS.has(u.expression.text)
  return ts.isIdentifier(u) ? isSanitizedEnv(findScopedBinding(fromNode, u.text)?.expr, fromNode, depth + 1) : false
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
    let hasDynamicLoad = false

    const collectImports = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
        && (node.moduleSpecifier.text === "child_process" || node.moduleSpecifier.text === "node:child_process")
        && node.importClause && !node.importClause.isTypeOnly) {
        if (node.importClause.name) namespaces.add(node.importClause.name.text)
        const bindings = node.importClause.namedBindings
        if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text)
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const imported = el.propertyName?.text ?? el.name.text
            if (!el.isTypeOnly && CHILD_METHODS.has(imported)) direct.set(el.name.text, imported)
          }
        }
      } else if (ts.isCallExpression(node) && isChildProcessModuleLoad(node)) {
        hasDynamicLoad = true
      }
      ts.forEachChild(node, collectImports)
    }
    collectImports(sf)
    if (direct.size === 0 && namespaces.size === 0 && !hasDynamicLoad) continue

    const resolveMethod = (expr: ts.Expression, callNode: ts.Node, depth = 0): string | undefined => {
      if (depth > 3) return undefined
      const u = unwrap(expr)
      if (ts.isIdentifier(u)) {
        const scoped = findScopedBinding(callNode, u.text)
        if (scoped) {
          if (scoped.childMethod) return scoped.childMethod
          return scoped.expr ? resolveMethod(scoped.expr, callNode, depth + 1) : undefined
        }
        return direct.get(u.text)
      }
      if (ts.isPropertyAccessExpression(u)) {
        const target = unwrap(u.expression)
        const isNs = (ts.isIdentifier(target) && (namespaces.has(target.text)
          || Boolean(findScopedBinding(callNode, target.text)?.expr && isChildProcessModuleLoad(findScopedBinding(callNode, target.text)!.expr!))))
          || isChildProcessModuleLoad(target)
        if (isNs) return CHILD_METHODS.has(u.name.text) ? u.name.text : undefined
      }
      if (ts.isBinaryExpression(u) && (u.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || u.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
        return resolveMethod(u.right, callNode, depth + 1) ?? resolveMethod(u.left, callNode, depth + 1)
      }
      if (ts.isCallExpression(u) && u.arguments[0] && (
        (ts.isIdentifier(u.expression) && u.expression.text === "promisify")
        || (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === "promisify")
      )) {
        return resolveMethod(u.arguments[0], callNode, depth + 1)
      }
      return undefined
    }

    const ordinals = new Map<string, number>()
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const method = resolveMethod(node.expression, node)
        if (method) {
          checkedCalls += 1
          const optsArg = method === "exec" || method === "execSync" ? node.arguments[1] : (node.arguments[2] ?? (node.arguments.length === 2 ? node.arguments[1] : undefined))
          const rawOpts = optsArg ? unwrap(optsArg) : undefined
          const optsObj = rawOpts && ts.isObjectLiteralExpression(rawOpts) ? rawOpts : (rawOpts && ts.isIdentifier(rawOpts) ? (() => { const i = findScopedBinding(node, rawOpts.text)?.expr; return i && ts.isObjectLiteralExpression(i) ? i : undefined })() : undefined)
          let envExpr: ts.Expression | undefined
          for (const prop of optsObj?.properties ?? []) {
            if (ts.isPropertyAssignment(prop)) {
              const name = propName(prop.name)
              if (name === "env") envExpr = prop.initializer
              else if (name === undefined) envExpr = undefined
            } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "env") envExpr = prop.name
            else if (ts.isSpreadAssignment(prop)) envExpr = undefined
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

  it("catches bypasses (missing env, spreads, require/import, util.promisify, destructured defaults, mergeEnvLayers, trailing ...opts) without scope bleed", () => {
    const report = scanSubprocessEnvHygiene([{
      file: "src/daemon/src/bad.ts",
      source: [
        'import { spawn, execFile } from "node:child_process";',
        'import * as util from "node:util";',
        'const execFileAsync = util.promisify(execFile);',
        'export async function leaky(deps: { spawnProcess?: typeof spawn }, extra: Record<string, unknown>, { runner = spawn }: { runner?: typeof spawn } = {}) {',
        '  spawn("chrome", ["--headless"], { stdio: "ignore" });',
        '  spawn("wrangler", ["dev"], { env: { ...process.env, NODE_ENV: "development" } });',
        '  const { spawnProcess = spawn } = deps; spawnProcess("npm", ["exec"], { env: process.env });',
        '  runner("r", [], { stdio: "ignore" });',
        '  void execFileAsync("reg", ["query"], { encoding: "utf8" });',
        '  const { spawn: reqSpawn } = require("node:child_process"); reqSpawn("a", [], { stdio: "ignore" });',
        '  require("child_process").execFileSync("b", []);',
        '  const dynCp = await import("node:child_process"); dynCp.spawn("c", []);',
        '  (await import("child_process")).execSync("d");',
        '  spawn("e", [], { env: mergeEnvLayers(process.env, []) });',
        '  spawn("f", [], { env: sanitizeChildEnv(process.env), ...extra });',
        '}',
        'export function clean(opts: Record<string, unknown>, runner: () => void) {',
        '  runner();',
        '  const env = sanitizeChildEnv(process.env, { NODE_ENV: "development" });',
        '  spawn("ok-1", [], { env });',
        '  spawn("ok-2", [], { ...opts, env: sanitizeChildEnv(process.env) });',
        '  const re = /foo/; re.exec("foo");',
        '}',
      ].join("\n"),
    }], { "src/daemon/src/stale.ts:oldFn:spawn:1": "obsolete" })
    expect(report.violations).toEqual([
      "src/daemon/src/bad.ts:5 (src/daemon/src/bad.ts:leaky:spawn:1) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:6 (src/daemon/src/bad.ts:leaky:spawn:2) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:7 (src/daemon/src/bad.ts:leaky:spawn:3) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:8 (src/daemon/src/bad.ts:leaky:spawn:4) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:9 (src/daemon/src/bad.ts:leaky:execFile:1) calls execFile without sanitized env",
      "src/daemon/src/bad.ts:10 (src/daemon/src/bad.ts:leaky:spawn:5) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:11 (src/daemon/src/bad.ts:leaky:execFileSync:1) calls execFileSync without sanitized env",
      "src/daemon/src/bad.ts:12 (src/daemon/src/bad.ts:leaky:spawn:6) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:13 (src/daemon/src/bad.ts:leaky:execSync:1) calls execSync without sanitized env",
      "src/daemon/src/bad.ts:14 (src/daemon/src/bad.ts:leaky:spawn:7) calls spawn without sanitized env",
      "src/daemon/src/bad.ts:15 (src/daemon/src/bad.ts:leaky:spawn:8) calls spawn without sanitized env",
    ])
    expect(report.staleAllowlist).toEqual(["src/daemon/src/stale.ts:oldFn:spawn:1"])
  })

  it("proves scrubbedProbeEnv is a strict superset of sanitizeChildEnv and scrubAgentSpawnEnv scrubs daemon secrets without breaking scoped vouchers", () => {
    const fixture: NodeJS.ProcessEnv = {
      ALOOK_MACHINE_KEY: "cmk", alook_machine_key: "cmt", ALOOK_ACCESS_CODE: "acc",
      ALOOK_PROXY_TOKEN: "raw", ALOOK_PROXY_TOKEN_FILE: "/tmp/v", alook_proxy_token_extra: "x",
      ALOOK_PROXY_CONFIG: "/tmp/proxy-config.json", alook_proxy_config: "/tmp/proxy-config-lower.json",
      ALOOK_LOCAL_BRIDGE_TOKEN: "b", ALOOK_LOCAL_BRIDGE_TOKEN_PATH: "/tmp/b", ALOOK_PAGE_SERVICE_KEY: "pk",
      npm_config_package: "@alook/daemon@latest", NODE_OPTIONS: "--r", LD_PRELOAD: "/x.so", DYLD_INSERT_LIBRARIES: "/x.dylib",
      CI: "true", PATH: "/usr/bin", ALOOK_DATA_DIR: "/home/.alook",
    }
    const shared = sanitizeChildEnv(fixture)
    const probe = scrubbedProbeEnv(undefined, fixture)
    const probeOverrideCi = scrubbedProbeEnv({ CI: "0" }, fixture)
    const agent = scrubAgentSpawnEnv(fixture)
    for (const key of Object.keys(fixture)) {
      if (!(key in shared)) expect(probe, `probe must strip ${key}`).not.toHaveProperty(key)
    }
    expect(probe).toEqual({ PATH: "/usr/bin", CI: "1" })
    expect(probeOverrideCi).toEqual({ PATH: "/usr/bin", CI: "0" })
    expect(agent).toMatchObject({ PATH: "/usr/bin", ALOOK_DATA_DIR: "/home/.alook", ALOOK_PROXY_TOKEN_FILE: "/tmp/v" })
    for (const k of ["ALOOK_MACHINE_KEY", "alook_machine_key", "ALOOK_ACCESS_CODE", "ALOOK_PROXY_TOKEN", "ALOOK_PROXY_CONFIG", "alook_proxy_config", "ALOOK_LOCAL_BRIDGE_TOKEN", "ALOOK_LOCAL_BRIDGE_TOKEN_PATH", "ALOOK_PAGE_SERVICE_KEY", "npm_config_package"]) {
      expect(agent).not.toHaveProperty(k)
    }
  })
})
