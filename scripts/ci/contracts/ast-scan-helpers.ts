import { existsSync, readdirSync, readFileSync } from "node:fs"
import { extname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/

export const DEFAULT_SCAN_SKIP_DIRS = new Set([
  "node_modules", "dist", "bundled", ".next", ".turbo", ".wrangler",
  ".render-deps", "storybook-static", "coverage", ".git", "gen", "target", "out",
])

export const toPosix = (p: string): string => p.split(sep).join("/")

export function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function walkRepoFiles(
  rootDir: string,
  roots: readonly string[],
  predicate: (relPath: string, fileName: string) => boolean,
  skipDirs: ReadonlySet<string> = DEFAULT_SCAN_SKIP_DIRS,
): Array<{ file: string; source: string }> {
  const out: Array<{ file: string; source: string }> = []
  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) walk(resolve(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      const fullPath = resolve(dir, entry.name)
      const rel = toPosix(relative(rootDir, fullPath))
      if (!predicate(rel, entry.name)) continue
      out.push({ file: rel, source: readFileSync(fullPath, "utf8") })
    }
  }
  for (const root of roots) walk(resolve(rootDir, root))
  return out.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}

export function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase()
  if (ext === ".tsx") return ts.ScriptKind.TSX
  if (ext === ".jsx") return ts.ScriptKind.JSX
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

export function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

export function propName(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (ts.isComputedPropertyName(name) && ts.isStringLiteral(name.expression)) return name.expression.text
  return undefined
}

export function enclosingFn(node: ts.Node): string {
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

export function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

export function collectImportAliases(sf: ts.SourceFile): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      if (!el.isTypeOnly && el.propertyName) {
        aliases.set(el.name.text, el.propertyName.text)
      }
    }
  }
  return aliases
}

export function canonicalCallee(expr: ts.Expression, aliases: ReadonlyMap<string, string>): string | null {
  const inner = unwrap(expr)
  if (ts.isIdentifier(inner)) return aliases.get(inner.text) ?? inner.text
  if (ts.isPropertyAccessExpression(inner)) return inner.name.text
  return null
}
