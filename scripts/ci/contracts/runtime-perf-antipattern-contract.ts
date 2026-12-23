import { existsSync, readdirSync, readFileSync } from "node:fs"
import { basename, relative, resolve, sep } from "node:path"
import ts from "typescript"

export interface RuntimePerfAntipatternViolation {
  file: string
  line: number
  rule:
    | "no-byte-by-byte-stream"
    | "no-nested-safeparse-in-superrefine"
    | "no-runtime-zod-schema-derivation"
    | "no-workers-concurrency-over-6"
  detail: string
}

export interface RuntimePerfAntipatternReport {
  scannedFileCount: number
  violations: RuntimePerfAntipatternViolation[]
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  "bundled",
  ".next",
  "out",
  ".turbo",
  ".wrangler",
  ".render-deps",
  "coverage",
  ".git",
  "scripts",
  "benchmark",
])

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TEST_OR_DECL_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__mocks__|test|tests|test-runtime|test-fixtures|test-utils)(?:\/|$)/
const TRANSIENT_DEPRECATION_FIXTURE_RE =
  /^eslint-deprecation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-\d+-(?:bad|ok)(?:\.config\.ts|\.test\.tsx|\.test\.ts|\.tsx|\.ts|\.mjs)$/
const ZOD_DERIVATION_METHODS = new Set([
  "strip",
  "extend",
  "omit",
  "pick",
  "partial",
  "loose",
  "passthrough",
  "strict",
  "required",
  "deepPartial",
])
const LEGACY_WEB_API_PREFIX = "src/web/src/app/api/"
const WORKERS_CONCURRENCY_PREFIXES = [
  "src/api/src/",
  "src/ws-do/src/",
  "src/shared/src/",
  "src/page-host/src/",
  "src/queue-worker/src/",
  "src/email-worker/src/",
  "src/release-host/src/",
] as const
const MAX_WORKERS_OUTBOUND_CONCURRENCY = 6
const CONCURRENCY_NAME_RE = /concurrency/i
/**
 * Exact `file:symbol` allowlist for intentionally tuned internal DO-stub fanout
 * concurrency above Workers' 6 simultaneous external/R2 subrequest cap.
 */
const WORKERS_CONCURRENCY_ALLOWLIST = new Set([
  "src/ws-do/src/routes/message-delivery.ts:targetDeliveryConcurrency",
])
const PREFILTER_RE = /highWaterMark|superRefine|concurrency|\.(?:strip|extend|omit|pick|partial|loose|passthrough|strict|required|deepPartial)\s*\(/i

function isZodSchemaReceiver(expr: ts.Expression): boolean {
  let current: ts.Expression = expr
  while (ts.isParenthesizedExpression(current)) current = current.expression
  if (
    ts.isCallExpression(current)
    && ts.isPropertyAccessExpression(current.expression)
  ) {
    const method = current.expression.name.text
    if (ZOD_DERIVATION_METHODS.has(method)) {
      return isZodSchemaReceiver(current.expression.expression)
    }
    if (ts.isIdentifier(current.expression.expression) && current.expression.expression.text === "z") {
      return true
    }
    return false
  }
  if (ts.isIdentifier(current)) return current.text.endsWith("Schema")
  if (ts.isPropertyAccessExpression(current)) return current.name.text.endsWith("Schema")
  return false
}

function isFunctionOrLoopNode(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isForStatement(node)
    || ts.isForInStatement(node)
    || ts.isForOfStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
  )
}

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/")
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function isProductionSource(relPath: string): boolean {
  return (
    SOURCE_EXT_RE.test(relPath)
    && !TEST_OR_DECL_RE.test(relPath)
    && !TEST_DIR_RE.test(relPath)
    && !TRANSIENT_DEPRECATION_FIXTURE_RE.test(basename(relPath))
  )
}

function collectFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      collectFiles(root, resolve(directory, entry.name), out)
      continue
    }
    if (!entry.isFile()) continue
    const relPath = toPosix(relative(root, resolve(directory, entry.name)))
    if (isProductionSource(relPath)) out.push(relPath)
  }
  return out
}

function isPropertyNamed(name: ts.PropertyName, target: string): boolean {
  return (ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === target
}

function isCreateReadStreamCall(node: ts.CallExpression): boolean {
  const expr = node.expression
  if (ts.isIdentifier(expr)) return expr.text === "createReadStream"
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === "createReadStream"
  return false
}

export function findRuntimePerfAntipatternsInSource(
  relPath: string,
  source: string,
): RuntimePerfAntipatternViolation[] {
  if (!PREFILTER_RE.test(source)) return []
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: RuntimePerfAntipatternViolation[] = []
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

  const topLevelFns = new Map<string, ts.Node>()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      topLevelFns.set(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          topLevelFns.set(decl.name.text, decl.initializer)
        }
      }
    }
  }

  const reportedSafeParseLines = new Set<number>()
  const scanForNestedSafeParse = (rootNode: ts.Node) => {
    const inner = (node: ts.Node) => {
      if (
        ts.isCallExpression(node)
        && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "safeParse"
      ) {
        const line = lineOf(node)
        if (!reportedSafeParseLines.has(line)) {
          reportedSafeParseLines.add(line)
          violations.push({
            file: relPath,
            line,
            rule: "no-nested-safeparse-in-superrefine",
            detail: "Nested .safeParse() inside .superRefine() re-validates already-parsed data; validate graph invariants directly.",
          })
        }
      }
      ts.forEachChild(node, inner)
    }
    inner(rootNode)
  }

  const reportedZodDerivationLines = new Set<number>()
  const skipZodDerivationForFile = relPath.startsWith(LEGACY_WEB_API_PREFIX)
  const checkWorkersConcurrency = WORKERS_CONCURRENCY_PREFIXES.some((prefix) => relPath.startsWith(prefix))

  const checkConcurrencyInitializer = (name: string, initializer: ts.Expression | undefined, node: ts.Node) => {
    if (!checkWorkersConcurrency || !initializer || !CONCURRENCY_NAME_RE.test(name)) return
    if (WORKERS_CONCURRENCY_ALLOWLIST.has(`${relPath}:${name}`)) return
    let expr = initializer
    while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
      expr = expr.expression
    }
    if (!ts.isNumericLiteral(expr)) return
    const value = Number(expr.text)
    if (Number.isFinite(value) && value > MAX_WORKERS_OUTBOUND_CONCURRENCY) {
      violations.push({
        file: relPath,
        line: lineOf(node),
        rule: "no-workers-concurrency-over-6",
        detail: `${name} = ${value} exceeds Cloudflare Workers' ${MAX_WORKERS_OUTBOUND_CONCURRENCY} simultaneous outbound connection limit.`,
      })
    }
  }

  const visit = (node: ts.Node, insideFunctionOrLoop: boolean) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      checkConcurrencyInitializer(node.name.text, node.initializer, node)
    } else if (ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined
      if (propName) checkConcurrencyInitializer(propName, node.initializer, node)
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      checkConcurrencyInitializer(node.name.text, node.initializer, node)
    }
    if (ts.isCallExpression(node)) {
      if (
        !skipZodDerivationForFile
        && insideFunctionOrLoop
        && ts.isPropertyAccessExpression(node.expression)
        && ZOD_DERIVATION_METHODS.has(node.expression.name.text)
        && isZodSchemaReceiver(node.expression.expression)
      ) {
        const line = lineOf(node)
        if (!reportedZodDerivationLines.has(line)) {
          reportedZodDerivationLines.add(line)
          violations.push({
            file: relPath,
            line,
            rule: "no-runtime-zod-schema-derivation",
            detail: `Runtime Zod schema derivation .${node.expression.name.text}() inside a function/loop allocates a new schema per call; hoist to module scope.`,
          })
        }
      }

      if (isCreateReadStreamCall(node) && node.arguments.length >= 2) {
        const opts = node.arguments[1]!
        if (ts.isObjectLiteralExpression(opts)) {
          for (const prop of opts.properties) {
            if (
              ts.isPropertyAssignment(prop)
              && isPropertyNamed(prop.name, "highWaterMark")
              && ts.isNumericLiteral(prop.initializer)
              && Number(prop.initializer.text) === 1
            ) {
              violations.push({
                file: relPath,
                line: lineOf(prop),
                rule: "no-byte-by-byte-stream",
                detail: "createReadStream(..., { highWaterMark: 1 }) reads 1 byte per chunk; use buffered reads (>= 4 KiB).",
              })
            }
          }
        }
      }

      if (
        ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === "superRefine"
        && node.arguments.length >= 1
      ) {
        const arg = node.arguments[0]!
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          scanForNestedSafeParse(arg)
        } else if (ts.isIdentifier(arg)) {
          const targetFn = topLevelFns.get(arg.text)
          if (targetFn) scanForNestedSafeParse(targetFn)
        }
      }
    }
    const nextInside = insideFunctionOrLoop || isFunctionOrLoopNode(node)
    ts.forEachChild(node, (child) => visit(child, nextInside))
  }
  visit(sf, false)
  return violations
}

export function validateRuntimePerfAntipatterns(
  root: string,
  fixtures?: ReadonlyArray<{ file: string; source: string }>,
): RuntimePerfAntipatternReport {
  if (fixtures) {
    const violations = fixtures.flatMap((entry) => findRuntimePerfAntipatternsInSource(entry.file, entry.source))
    return { scannedFileCount: fixtures.length, violations }
  }
  const files = collectFiles(root, resolve(root, "src"))
  const violations: RuntimePerfAntipatternViolation[] = []
  for (const relPath of files) {
    const source = readFileSync(resolve(root, relPath), "utf8")
    violations.push(...findRuntimePerfAntipatternsInSource(relPath, source))
  }
  return { scannedFileCount: files.length, violations }
}
