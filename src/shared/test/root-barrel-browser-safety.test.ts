import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const sharedSrcRoot = resolve(import.meta.dirname, "../src")
const sharedDbRoot = resolve(sharedSrcRoot, "db")

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/")
}

function isTypeOnlyImport(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return false
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)
}

function isTypeOnlyExport(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  if (!clause || !ts.isNamedExports(clause)) return false
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly)
}

function extractRuntimeSpecifiers(filePath: string, source: string): string[] {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !isTypeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && !isTypeOnlyExport(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0]
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          found.push(arg0.text)
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          found.push(arg0.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function resolveRelativeTsFile(fromFile: string, specifier: string): string | null {
  const base = resolve(dirname(fromFile), specifier).replace(/\.(?:[cm]?js|jsx)$/, "")
  for (const candidate of [`${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), base]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

function collectRootBarrelDbLeaks(entryFile: string): string[] {
  const visited = new Set<string>()
  const leaks: string[] = []

  const walk = (filePath: string, chain: string[]) => {
    const rel = toPosix(relative(sharedSrcRoot, filePath))
    if (visited.has(rel)) return
    visited.add(rel)

    const source = readFileSync(filePath, "utf8")
    for (const specifier of extractRuntimeSpecifiers(filePath, source)) {
      if (specifier === "drizzle-orm" || specifier.startsWith("drizzle-orm/")) {
        leaks.push(`${[...chain, rel].join(" -> ")} imports "${specifier}"`)
        continue
      }
      if (!specifier.startsWith(".")) continue
      const target = resolveRelativeTsFile(filePath, specifier)
      if (!target) continue
      const relFromDb = relative(sharedDbRoot, target)
      if (relFromDb === "" || (!relFromDb.startsWith("..") && !relFromDb.startsWith(sep))) {
        leaks.push(`${[...chain, rel].join(" -> ")} imports "${specifier}" (${toPosix(relative(sharedSrcRoot, target))})`)
        continue
      }
      walk(target, [...chain, rel])
    }
  }

  walk(entryFile, [])
  return leaks
}

describe("@alook/shared root barrel browser safety", () => {
  it("never transitively imports drizzle-orm or src/shared/src/db/* at runtime from src/shared/src/index.ts", () => {
    const leaks = collectRootBarrelDbLeaks(resolve(sharedSrcRoot, "index.ts"))
    expect(leaks).toEqual([])
  })
})
