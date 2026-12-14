import { existsSync, readdirSync, readFileSync } from "node:fs"
import { relative, resolve, sep } from "node:path"
import ts from "typescript"

export interface RuntimePerfAntipatternViolation {
  file: string
  line: number
  rule: "no-byte-by-byte-stream" | "no-nested-safeparse-in-superrefine"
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
  ".open-next",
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
const PREFILTER_RE = /highWaterMark|superRefine/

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
  return SOURCE_EXT_RE.test(relPath) && !TEST_OR_DECL_RE.test(relPath) && !TEST_DIR_RE.test(relPath)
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

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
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
    ts.forEachChild(node, visit)
  }
  visit(sf)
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
