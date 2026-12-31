import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"

export const WORKER_EDGE_CACHE_RUNTIME_ROOTS = [
  "src/api/src",
  "src/web/src",
  "src/web/blog/src",
  "src/web/auth",
  "src/web/discord",
  "src/ws-do/src",
  "src/queue-worker/src",
  "src/email-worker/src",
  "src/page-host/src",
  "src/release-host/src",
  "src/shared/src",
] as const

export const WORKER_EDGE_CACHE_EXTRA_FILES = [
  "src/web/custom-worker.ts",
  "src/web/blog/custom-worker.ts",
] as const

const SOURCE_FILE_EXT_RE = /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx)$/
const TEST_OR_TYPE_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|\.d\.ts)$/
const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "bundled",
  ".cache",
  ".next",
  ".wrangler",
  "out",
  "coverage",
  "__tests__",
  "__fixtures__",
  "test-fixtures",
])

const CACHE_METHODS = new Set(["match", "put", "delete"])
const NON_CACHE_CTORS = new Set(["Map", "Set", "WeakMap", "WeakSet", "Headers", "URLSearchParams"])
const HARDCODED_HTTP_ORIGIN_RE = /^https?:\/\/[^/\s]+/i
const MAX_TRACE_DEPTH = 10

export interface WorkerEdgeCacheOriginViolation {
  readonly file: string
  readonly line: number
  readonly reason: "hardcoded_origin" | "bare_relative_path"
  readonly snippet: string
}

export function matchesEdgeCachePrefilter(source: string): boolean {
  return /\bcaches\b/.test(source)
    && /(?:\.default\b|\[\s*["'`]default["'`]\s*\]|\bdefault\??\s*:\s*Cache\b)/.test(source)
}

function collectRuntimeSourceFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      if (!SOURCE_FILE_EXT_RE.test(entry.name) || TEST_OR_TYPE_FILE_RE.test(entry.name)) continue
      files.push(fullPath)
    }
  }
  for (const relDir of WORKER_EDGE_CACHE_RUNTIME_ROOTS) {
    const absDir = resolve(root, relDir)
    if (existsSync(absDir)) walk(absDir)
  }
  for (const relFile of WORKER_EDGE_CACHE_EXTRA_FILES) {
    const absFile = resolve(root, relFile)
    if (existsSync(absFile)) files.push(absFile)
  }
  return files.sort()
}

function scriptKindForPath(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (/\.(?:js|mjs|cjs)$/.test(filePath)) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
      || ts.isNonNullExpression(cur)
      || ts.isAwaitExpression(cur)
    ) {
      cur = cur.expression
      continue
    }
    return cur
  }
}

function isCachesDefaultExpr(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr)
  if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "default") {
    const base = unwrapExpr(unwrapped.expression)
    if (ts.isIdentifier(base) && base.text === "caches") return true
    if (ts.isPropertyAccessExpression(base) && base.name.text === "caches") return true
  }
  if (
    ts.isElementAccessExpression(unwrapped)
    && ts.isStringLiteralLike(unwrapped.argumentExpression)
    && unwrapped.argumentExpression.text === "default"
  ) {
    const base = unwrapExpr(unwrapped.expression)
    if (ts.isIdentifier(base) && base.text === "caches") return true
    if (ts.isPropertyAccessExpression(base) && base.name.text === "caches") return true
  }
  return false
}

function collectReturnExprs(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body]
  const returns: ts.Expression[] = []
  const visit = (node: ts.Node) => {
    if (ts.isFunctionLike(node) && node !== body.parent) return
    if (ts.isReturnStatement(node) && node.expression) returns.push(node.expression)
    ts.forEachChild(node, visit)
  }
  visit(body)
  return returns
}

interface LocalFunctionInfo {
  readonly params: readonly string[]
  readonly returns: readonly ts.Expression[]
}

interface FileSymbols {
  readonly varInits: Map<string, ts.Expression[]>
  readonly functions: Map<string, LocalFunctionInfo>
  readonly nonCacheVars: Set<string>
  readonly cacheVars: Set<string>
}

function isNonCacheInit(expr: ts.Expression): boolean {
  const unwrapped = unwrapExpr(expr)
  return ts.isNewExpression(unwrapped)
    && ts.isIdentifier(unwrapped.expression)
    && NON_CACHE_CTORS.has(unwrapped.expression.text)
}

function indexFileSymbols(sf: ts.SourceFile): FileSymbols {
  const varInits = new Map<string, ts.Expression[]>()
  const functions = new Map<string, LocalFunctionInfo>()
  const nonCacheVars = new Set<string>()
  const cacheVars = new Set<string>()

  const addVar = (name: string, init: ts.Expression) => {
    const list = varInits.get(name) ?? []
    list.push(init)
    varInits.set(name, list)
    if (isNonCacheInit(init)) nonCacheVars.add(name)
    if (isCachesDefaultExpr(init)) cacheVars.add(name)
  }

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpr(node.initializer)
      addVar(node.name.text, init)
      if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
        const params = init.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""))
        functions.set(node.name.text, { params, returns: collectReturnExprs(init.body) })
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      const params = node.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : ""))
      functions.set(node.name.text, { params, returns: collectReturnExprs(node.body) })
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  // Mark variables initialized from local helpers that touch caches.default (e.g. getEdgeCache()).
  for (const [fnName, info] of functions) {
    if (info.returns.some((r) => /caches/.test(r.getText(sf)) && /default/.test(r.getText(sf)))) {
      for (const [varName, inits] of varInits) {
        if (
          inits.some(
            (init) => ts.isCallExpression(init)
              && ts.isIdentifier(init.expression)
              && init.expression.text === fnName,
          )
        ) {
          cacheVars.add(varName)
        }
      }
    }
  }

  return { varInits, functions, nonCacheVars, cacheVars }
}

function isCacheReceiver(expr: ts.Expression, symbols: FileSymbols): boolean {
  const unwrapped = unwrapExpr(expr)
  if (isCachesDefaultExpr(unwrapped)) return true
  if (ts.isIdentifier(unwrapped)) {
    if (symbols.nonCacheVars.has(unwrapped.text)) return false
    if (symbols.cacheVars.has(unwrapped.text)) return true
    return /cache/i.test(unwrapped.text)
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const prop = unwrapped.name.text
    if (prop === "default" && isCachesDefaultExpr(unwrapped)) return true
    if (ts.isIdentifier(unwrapped.expression) && symbols.nonCacheVars.has(unwrapped.expression.text)) {
      return false
    }
    return /cache/i.test(prop)
  }
  return false
}

function classifyLiteralText(text: string): "hardcoded_origin" | "bare_relative_path" | null {
  const trimmed = text.trim()
  if (HARDCODED_HTTP_ORIGIN_RE.test(trimmed)) return "hardcoded_origin"
  if (trimmed.startsWith("/")) return "bare_relative_path"
  return null
}

function inspectKeyExpr(
  expr: ts.Expression,
  symbols: FileSymbols,
  sf: ts.SourceFile,
  envBindings: ReadonlyMap<string, ts.Expression>,
  visited: Set<ts.Node>,
  depth: number,
): "hardcoded_origin" | "bare_relative_path" | null {
  if (depth > MAX_TRACE_DEPTH) return null
  const cur = unwrapExpr(expr)
  if (visited.has(cur)) return null
  visited.add(cur)

  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    return classifyLiteralText(cur.text)
  }

  if (ts.isTemplateExpression(cur)) {
    const headHit = classifyLiteralText(cur.head.text)
    if (headHit) return headHit
    if (cur.head.text.trim() === "" && cur.templateSpans.length > 0) {
      return inspectKeyExpr(
        cur.templateSpans[0]!.expression,
        symbols,
        sf,
        envBindings,
        visited,
        depth + 1,
      )
    }
    return null
  }

  if (ts.isBinaryExpression(cur)) {
    if (cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const leftHit = inspectKeyExpr(cur.left, symbols, sf, envBindings, visited, depth + 1)
      if (leftHit) return leftHit
      return null
    }
    if (
      cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
      || cur.operatorToken.kind === ts.SyntaxKind.BarBarToken
    ) {
      return (
        inspectKeyExpr(cur.left, symbols, sf, envBindings, visited, depth + 1)
        ?? inspectKeyExpr(cur.right, symbols, sf, envBindings, visited, depth + 1)
      )
    }
    return null
  }

  if (ts.isConditionalExpression(cur)) {
    return (
      inspectKeyExpr(cur.whenTrue, symbols, sf, envBindings, visited, depth + 1)
      ?? inspectKeyExpr(cur.whenFalse, symbols, sf, envBindings, visited, depth + 1)
    )
  }

  if (
    ts.isNewExpression(cur)
    && ts.isIdentifier(cur.expression)
    && (cur.expression.text === "Request" || cur.expression.text === "URL")
    && cur.arguments
    && cur.arguments.length > 0
  ) {
    const firstHit = inspectKeyExpr(cur.arguments[0]!, symbols, sf, envBindings, visited, depth + 1)
    if (firstHit) {
      // `new URL("/path", dynamicBase)` is valid only if `base` is dynamic and not hardcoded.
      if (cur.expression.text === "URL" && cur.arguments.length >= 2 && firstHit === "bare_relative_path") {
        return inspectKeyExpr(cur.arguments[1]!, symbols, sf, envBindings, visited, depth + 1)
      }
      return firstHit
    }
    if (cur.expression.text === "URL" && cur.arguments.length >= 2) {
      return inspectKeyExpr(cur.arguments[1]!, symbols, sf, envBindings, visited, depth + 1)
    }
    return null
  }

  if (ts.isCallExpression(cur)) {
    if (
      ts.isPropertyAccessExpression(cur.expression)
      && cur.expression.name.text === "toString"
      && cur.arguments.length === 0
    ) {
      return inspectKeyExpr(cur.expression.expression, symbols, sf, envBindings, visited, depth + 1)
    }
    if (ts.isIdentifier(cur.expression)) {
      const fnInfo = symbols.functions.get(cur.expression.text)
      if (fnInfo) {
        const nextBindings = new Map<string, ts.Expression>()
        fnInfo.params.forEach((param, idx) => {
          if (param && cur.arguments[idx]) nextBindings.set(param, cur.arguments[idx]!)
        })
        for (const ret of fnInfo.returns) {
          const hit = inspectKeyExpr(ret, symbols, sf, nextBindings, new Set(visited), depth + 1)
          if (hit) return hit
        }
      }
    }
    return null
  }

  if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.expression)) {
    const inits = symbols.varInits.get(cur.expression.text) ?? []
    for (const init of inits) {
      const resolved = resolveObjectPropFromExpr(init, cur.name.text, symbols)
      for (const propExpr of resolved) {
        const hit = inspectKeyExpr(propExpr, symbols, sf, envBindings, new Set(visited), depth + 1)
        if (hit) return hit
      }
    }
    return null
  }

  if (ts.isIdentifier(cur)) {
    const bound = envBindings.get(cur.text)
    if (bound) {
      return inspectKeyExpr(bound, symbols, sf, new Map(), visited, depth + 1)
    }
    const inits = symbols.varInits.get(cur.text) ?? []
    for (const init of inits) {
      const hit = inspectKeyExpr(init, symbols, sf, envBindings, new Set(visited), depth + 1)
      if (hit) return hit
    }
  }

  return null
}

function resolveObjectPropFromExpr(
  expr: ts.Expression,
  propName: string,
  symbols: FileSymbols,
): ts.Expression[] {
  const cur = unwrapExpr(expr)
  const found: ts.Expression[] = []
  const extractFromObj = (obj: ts.ObjectLiteralExpression) => {
    for (const prop of obj.properties) {
      if (
        ts.isPropertyAssignment(prop)
        && ts.isIdentifier(prop.name)
        && prop.name.text === propName
      ) {
        found.push(prop.initializer)
      }
    }
  }
  if (ts.isObjectLiteralExpression(cur)) {
    extractFromObj(cur)
  } else if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression)) {
    const fnInfo = symbols.functions.get(cur.expression.text)
    if (fnInfo) {
      for (const ret of fnInfo.returns) {
        const unwrappedRet = unwrapExpr(ret)
        if (ts.isObjectLiteralExpression(unwrappedRet)) extractFromObj(unwrappedRet)
      }
    }
  }
  return found
}

export function scanFileForEdgeCacheOriginViolations(
  relFile: string,
  source: string,
): WorkerEdgeCacheOriginViolation[] {
  if (!matchesEdgeCachePrefilter(source)) return []
  const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, scriptKindForPath(relFile))
  const symbols = indexFileSymbols(sf)
  const violations: WorkerEdgeCacheOriginViolation[] = []

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && CACHE_METHODS.has(node.expression.name.text)
      && node.arguments.length >= 1
      && isCacheReceiver(node.expression.expression, symbols)
    ) {
      const keyArg = node.arguments[0]!
      const reason = inspectKeyExpr(keyArg, symbols, sf, new Map(), new Set(), 0)
      if (reason) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        violations.push({
          file: relFile,
          line: pos.line + 1,
          reason,
          snippet: node.getText(sf).replace(/\s+/g, " ").slice(0, 140),
        })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

export function scanWorkerEdgeCacheOrigins(root: string): {
  readonly scannedCount: number
  readonly matchedFiles: string[]
  readonly violations: WorkerEdgeCacheOriginViolation[]
} {
  const files = collectRuntimeSourceFiles(root)
  const matchedFiles: string[] = []
  const violations: WorkerEdgeCacheOriginViolation[] = []

  for (const absPath of files) {
    const source = readFileSync(absPath, "utf8")
    if (!matchesEdgeCachePrefilter(source)) continue
    const relPath = relative(root, absPath).replaceAll("\\", "/")
    matchedFiles.push(relPath)
    violations.push(...scanFileForEdgeCacheOriginViolations(relPath, source))
  }

  return { scannedCount: files.length, matchedFiles, violations }
}
