import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

export const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const parsedFileCache = new Map<string, ts.SourceFile>()

export function parseTsFixture(source: string, fileName = "fixture.ts"): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

export function parseTs(relativeFile: string): ts.SourceFile {
  const cached = parsedFileCache.get(relativeFile)
  if (cached) return cached
  const fullPath = path.join(SRC_ROOT, relativeFile)
  const sf = parseTsFixture(readFileSync(fullPath, "utf8"), fullPath)
  parsedFileCache.set(relativeFile, sf)
  return sf
}

export function walkProductionTs(dir: string, out: string[] = [], baseDir = SRC_ROOT): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "test" && entry.name !== "test-fixtures" && entry.name !== "__tests__") walkProductionTs(full, out, baseDir)
      continue
    }
    if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec|stories)\./.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(path.relative(baseDir, full).replaceAll("\\", "/"))
    }
  }
  return out.sort()
}

export function unwrapTsExpression(node: ts.Expression): ts.Expression {
  let current = node
  while (
    ts.isParenthesizedExpression(current)
    || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isNonNullExpression(current)
  ) current = current.expression
  return current
}

export function collectReturnExprs(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body]
  const out: ts.Expression[] = []
  const walk = (n: ts.Node): void => {
    if (n !== body && (ts.isFunctionLike(n) || ts.isClassLike(n))) return
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression)
    ts.forEachChild(n, walk)
  }
  walk(body)
  return out
}

export function findConstInit(
  name: string,
  fromNode: ts.Node,
): { init: ts.Expression; destructuredProp?: string; sf: ts.SourceFile } | null {
  const sf = fromNode.getSourceFile()
  let scope: ts.Node | undefined = ts.isSourceFile(fromNode) ? fromNode : fromNode.parent
  while (scope) {
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const stmt of scope.statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name && decl.initializer) return { init: decl.initializer, sf }
          if (ts.isObjectBindingPattern(decl.name) && decl.initializer) {
            for (const el of decl.name.elements) {
              if (ts.isIdentifier(el.name) && el.name.text === name) {
                const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
                return { init: decl.initializer, destructuredProp: prop, sf }
              }
            }
          }
        }
      }
    }
    scope = scope.parent
  }
  return null
}

export function resolveRelativeModule(importerRel: string, specifier: string): string | null {
  const base = specifier.startsWith("@/")
    ? path.join(SRC_ROOT, specifier.slice(2))
    : specifier.startsWith(".") ? path.resolve(path.dirname(path.join(SRC_ROOT, importerRel)), specifier) : null
  if (!base) return null
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (existsSync(candidate) && candidate.startsWith(SRC_ROOT)) return path.relative(SRC_ROOT, candidate).replaceAll("\\", "/")
  }
  return null
}
