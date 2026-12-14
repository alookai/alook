import { existsSync, readFileSync, statSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export interface CliColdStartViolation {
  file: string
  line: number
  specifier: string
  reason: string
  chain: string[]
}

export interface CliColdStartReport {
  entryFile: string
  visitedFileCount: number
  violations: CliColdStartViolation[]
}

const FORBIDDEN_ROOT_BARREL = "@alook/shared"

function toPosix(filePath: string): string {
  return filePath.split(sep).join("/")
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX
  if (filePath.endsWith(".jsx")) return ts.ScriptKind.JSX
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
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

function extractStaticValueSpecifiers(filePath: string, source: string): Array<{ line: number; specifier: string }> {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
  const found: Array<{ line: number; specifier: string }> = []
  const push = (node: ts.Node, specifier: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    found.push({ line: line + 1, specifier })
  }
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && !isTypeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node, node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && !isTypeOnlyExport(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node, node.moduleSpecifier.text)
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
      push(node, node.moduleReference.expression.text)
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]!)) {
      push(node, node.arguments[0]!.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function resolveRelativeFile(fromAbsPath: string, specifier: string, virtualFiles?: ReadonlyMap<string, string>, root?: string): string | null {
  const base = resolve(dirname(fromAbsPath), specifier).replace(/\.(?:[cm]?js|jsx)$/, "")
  const candidates = [
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
    resolve(base, "index.js"),
    base,
  ]
  for (const candidate of candidates) {
    if (virtualFiles && root) {
      const rel = toPosix(relative(root, candidate))
      if (virtualFiles.has(rel)) return candidate
    }
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

export function validateCliColdStartGraph(
  root: string,
  entryRelPath = "src/daemon/src/cli/index.ts",
  virtualFiles?: ReadonlyMap<string, string>,
): CliColdStartReport {
  const visited = new Set<string>()
  const violations: CliColdStartViolation[] = []
  const entryAbs = resolve(root, entryRelPath)

  const readFile = (absPath: string, relPath: string): string | null => {
    if (virtualFiles?.has(relPath)) return virtualFiles.get(relPath)!
    if (!existsSync(absPath)) return null
    return readFileSync(absPath, "utf8")
  }

  const walk = (absPath: string, chain: string[]) => {
    const relPath = toPosix(relative(root, absPath))
    if (visited.has(relPath)) return
    visited.add(relPath)
    const source = readFile(absPath, relPath)
    if (source === null) {
      violations.push({
        file: relPath,
        line: 1,
        specifier: relPath,
        reason: "CLI entrypoint or transitive module does not exist on disk",
        chain,
      })
      return
    }
    for (const { line, specifier } of extractStaticValueSpecifiers(relPath, source)) {
      if (specifier === FORBIDDEN_ROOT_BARREL) {
        violations.push({
          file: relPath,
          line,
          specifier,
          reason: "Static value import of @alook/shared root barrel pulls Drizzle/full schemas into CLI cold start; import a leaf subpath or use dynamic import().",
          chain: [...chain, relPath],
        })
        continue
      }
      if (!specifier.startsWith(".")) continue
      const target = resolveRelativeFile(absPath, specifier, virtualFiles, root)
      if (!target) {
        violations.push({
          file: relPath,
          line,
          specifier,
          reason: "Unresolved relative static import in CLI transitive graph (fail-closed)",
          chain: [...chain, relPath],
        })
        continue
      }
      walk(target, [...chain, relPath])
    }
  }

  walk(entryAbs, [])
  return {
    entryFile: entryRelPath,
    visitedFileCount: visited.size,
    violations,
  }
}
