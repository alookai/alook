import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"

export interface WebApiBoundaryViolation {
  file: string
  line: number
  specifier: string
  reason: string
}

export interface WebApiBoundaryReport {
  scannedWebFiles: number
  scannedApiServiceFiles: number
  violations: WebApiBoundaryViolation[]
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
  "test-results",
  "blob-report",
  "e2e-service-logs",
  "e2e-shard-manifest",
])

const SOURCE_EXT_RE = /\.(?:[cm]?[jt]s|[jt]sx)$/
const TEST_OR_DECL_RE = /\.(?:test|spec|stories)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/
const TEST_DIR_RE = /(?:^|\/)(?:__tests__|__mocks__|test|tests|test-runtime|test-fixtures|test-utils)(?:\/|$)/

const WEB_PREFILTER_RE = /@alook\/api|\bhono\b|\.\.\/.*api\b/
const API_SERVICES_PREFILTER_RE = /\bhono\b|@alook\/api|\.\.(?:\/|['"`])/

const ALLOWED_WEB_VALUE_SPECIFIER = "@alook/api/services"
const ALLOWED_WEB_TYPE_SPECIFIERS = new Set(["@alook/api/services", "@alook/api/types"])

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
  if (!SOURCE_EXT_RE.test(relPath)) return false
  if (TEST_OR_DECL_RE.test(relPath)) return false
  if (TEST_DIR_RE.test(relPath)) return false
  return true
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
    const fullPath = resolve(directory, entry.name)
    const relPath = toPosix(relative(root, fullPath))
    if (!isProductionSource(relPath)) continue
    out.push(relPath)
  }
  return out
}

function isHonoPackageSpecifier(specifier: string): boolean {
  return (
    specifier === "hono"
    || specifier.startsWith("hono/")
    || specifier.startsWith("@hono/")
  )
}

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  if (!bindings) return false
  if (ts.isNamespaceImport(bindings)) return false
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  if (!clause || !ts.isNamedExports(clause)) return false
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly)
}

function lineOf(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function resolvesIntoDir(root: string, importerRel: string, specifier: string, targetPrefix: string): boolean {
  if (!specifier.startsWith(".")) return false
  const resolved = toPosix(relative(root, resolve(dirname(resolve(root, importerRel)), specifier)))
  return resolved === targetPrefix || resolved.startsWith(`${targetPrefix}/`)
}

export function inspectWebSource(
  root: string,
  relPath: string,
  sourceText: string,
): WebApiBoundaryViolation[] {
  if (!WEB_PREFILTER_RE.test(sourceText)) return []
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: WebApiBoundaryViolation[] = []

  const checkSpecifier = (node: ts.Node, specifier: string, isTypeOnly: boolean, kind: string) => {
    if (isHonoPackageSpecifier(specifier)) {
      violations.push({
        file: relPath,
        line: lineOf(sf, node),
        specifier,
        reason: `src/web must not ${kind} Hono runtime package "${specifier}"`,
      })
      return
    }
    if (specifier === "@alook/api" || specifier.startsWith("@alook/api/")) {
      if (isTypeOnly) {
        if (!ALLOWED_WEB_TYPE_SPECIFIERS.has(specifier)) {
          violations.push({
            file: relPath,
            line: lineOf(sf, node),
            specifier,
            reason: `src/web may only type-import "@alook/api/types" or "@alook/api/services", got "${specifier}"`,
          })
        }
      } else if (specifier !== ALLOWED_WEB_VALUE_SPECIFIER) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          specifier,
          reason: specifier === "@alook/api/types"
            ? `src/web must use "import type" for "@alook/api/types"`
            : `src/web may only value-import "@alook/api/services", got "${specifier}"`,
        })
      }
      return
    }
    if (resolvesIntoDir(root, relPath, specifier, "src/api")) {
      violations.push({
        file: relPath,
        line: lineOf(sf, node),
        specifier,
        reason: `src/web must not escape via relative path into src/api ("${specifier}")`,
      })
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text, isTypeOnlyImportDeclaration(node), "import")
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text, isTypeOnlyExportDeclaration(node), "re-export")
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0]
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          checkSpecifier(node, arg0.text, false, "dynamically import")
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          checkSpecifier(node, arg0.text, false, "require")
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

export function inspectApiServiceSource(
  root: string,
  relPath: string,
  sourceText: string,
): WebApiBoundaryViolation[] {
  if (!API_SERVICES_PREFILTER_RE.test(sourceText)) return []
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const violations: WebApiBoundaryViolation[] = []

  const checkSpecifier = (node: ts.Node, specifier: string, kind: string) => {
    if (isHonoPackageSpecifier(specifier)) {
      violations.push({
        file: relPath,
        line: lineOf(sf, node),
        specifier,
        reason: `src/api/src/services must remain Hono-free (found ${kind} of "${specifier}")`,
      })
      return
    }
    if (specifier === "@alook/api" || specifier.startsWith("@alook/api/")) {
      violations.push({
        file: relPath,
        line: lineOf(sf, node),
        specifier,
        reason: `src/api/src/services must not self-import "${specifier}"`,
      })
      return
    }
    if (specifier.startsWith(".")) {
      const resolved = toPosix(relative(root, resolve(dirname(resolve(root, relPath)), specifier)))
      if (
        resolved === "src/api/src"
        || resolved === "src/api/src/app"
        || resolved === "src/api/src/app.ts"
        || resolved === "src/api/src/index"
        || resolved === "src/api/src/index.ts"
        || resolved === "src/api/src/factory"
        || resolved === "src/api/src/factory.ts"
        || resolved.startsWith("src/api/src/routes/")
        || resolved === "src/api/src/routes"
        || resolved.startsWith("src/api/src/middleware/")
        || resolved === "src/api/src/middleware"
      ) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          specifier,
          reason: `src/api/src/services must not depend on Hono app/routes/middleware ("${specifier}")`,
        })
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text, "import")
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text, "re-export")
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0]
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          checkSpecifier(node, arg0.text, "dynamic import")
        } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
          checkSpecifier(node, arg0.text, "require")
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

export function checkRootPackageJsonNoApiDependency(root: string): WebApiBoundaryViolation[] {
  const pkgPath = resolve(root, "package.json")
  const manifest = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>
  const sections = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const
  const violations: WebApiBoundaryViolation[] = []
  for (const section of sections) {
    const deps = manifest[section]
    if (deps && typeof deps === "object" && Object.hasOwn(deps, "@alook/api")) {
      violations.push({
        file: "package.json",
        line: 1,
        specifier: "@alook/api",
        reason: `Root package.json must not declare @alook/api in ${section} (causes Turbo dependency cycle)`,
      })
    }
  }
  return violations
}

export function scanWebApiImportBoundaries(
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
): WebApiBoundaryReport {
  const webFiles = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith("src/web/") && isProductionSource(file))
        .sort()
    : [
        ...collectFiles(root, resolve(root, "src/web/src")),
        ...collectFiles(root, resolve(root, "src/web/blog/src")),
        ...collectFiles(root, resolve(root, "src/web/auth")),
        ...(existsSync(resolve(root, "src/web/custom-worker.ts")) ? ["src/web/custom-worker.ts"] : []),
      ].sort()

  const apiServiceFiles = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) => file.startsWith("src/api/src/services/") && isProductionSource(file))
        .sort()
    : collectFiles(root, resolve(root, "src/api/src/services")).sort()

  const violations: WebApiBoundaryViolation[] = []

  for (const relPath of webFiles) {
    const sourceText = virtualFiles ? virtualFiles[relPath]! : readFileSync(resolve(root, relPath), "utf8")
    violations.push(...inspectWebSource(root, relPath, sourceText))
  }

  for (const relPath of apiServiceFiles) {
    const sourceText = virtualFiles ? virtualFiles[relPath]! : readFileSync(resolve(root, relPath), "utf8")
    violations.push(...inspectApiServiceSource(root, relPath, sourceText))
  }

  if (!virtualFiles) {
    violations.push(...checkRootPackageJsonNoApiDependency(root))
  }

  return {
    scannedWebFiles: webFiles.length,
    scannedApiServiceFiles: apiServiceFiles.length,
    violations,
  }
}
