import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"

export const SHARED_SOURCE_ROOT = "src/shared/src"

export interface ExtensionlessImportViolation {
  file: string
  line: number
  specifier: string
  message: string
}

export interface ExtensionlessImportReport {
  scannedFileCount: number
  violations: ExtensionlessImportViolation[]
}

export interface SyntheticSharedSourceFile {
  file: string
  source: string
}

const SKIPPED_DIRS = new Set([
  "node_modules",
  "dist",
  ".turbo",
  ".cache",
  "coverage",
])

const SCANNED_EXT_RE = /\.(?:ts|tsx|mts|cts)$/
const FORBIDDEN_RELATIVE_JS_SPECIFIER_RE = /^\.\.?\/.*\.(?:js|jsx|mjs|cjs)$/i

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith(".tsx")) return ts.ScriptKind.TSX
  return ts.ScriptKind.TS
}

function stripSpecifierQueryAndHash(specifier: string): string {
  const queryIdx = specifier.indexOf("?")
  const hashIdx = specifier.indexOf("#")
  const cut = queryIdx === -1
    ? hashIdx
    : hashIdx === -1
      ? queryIdx
      : Math.min(queryIdx, hashIdx)
  return cut === -1 ? specifier : specifier.slice(0, cut)
}

export function isForbiddenRelativeJsSpecifier(specifier: string): boolean {
  return FORBIDDEN_RELATIVE_JS_SPECIFIER_RE.test(stripSpecifierQueryAndHash(specifier))
}

function stringLiteralText(node: ts.Node | undefined): string | null {
  if (!node) return null
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  return null
}

export function findRelativeJsSpecifiersInSource(
  filePath: string,
  source: string,
): ExtensionlessImportViolation[] {
  const normalizedFile = filePath.replaceAll("\\", "/")
  const sourceFile = ts.createSourceFile(
    normalizedFile,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(normalizedFile),
  )
  const violations: ExtensionlessImportViolation[] = []

  const recordIfForbidden = (specifierNode: ts.Node | undefined) => {
    const specifier = stringLiteralText(specifierNode)
    if (specifier === null || !specifierNode) return
    if (!isForbiddenRelativeJsSpecifier(specifier)) return
    const { line } = sourceFile.getLineAndCharacterOfPosition(specifierNode.getStart(sourceFile))
    const lineNumber = line + 1
    violations.push({
      file: normalizedFile,
      line: lineNumber,
      specifier,
      message: `${normalizedFile}:${lineNumber} imports "${specifier}" with a JS extension; @alook/shared exports raw TypeScript and @alook/web Turbopack rejects relative .js/.jsx/.mjs/.cjs specifiers. Use an extensionless relative import instead.`,
    })
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      recordIfForbidden(node.moduleSpecifier)
    } else if (ts.isExportDeclaration(node)) {
      recordIfForbidden(node.moduleSpecifier)
    } else if (
      ts.isImportEqualsDeclaration(node)
      && ts.isExternalModuleReference(node.moduleReference)
    ) {
      recordIfForbidden(node.moduleReference.expression)
    } else if (
      ts.isImportTypeNode(node)
      && ts.isLiteralTypeNode(node.argument)
    ) {
      recordIfForbidden(node.argument.literal)
    } else if (
      ts.isModuleDeclaration(node)
      && ts.isStringLiteral(node.name)
    ) {
      recordIfForbidden(node.name)
    } else if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequireCall = ts.isIdentifier(node.expression) && node.expression.text === "require"
      const isRequireResolve = ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression)
        && node.expression.expression.text === "require"
        && node.expression.name.text === "resolve"
      const isImportMetaResolve = ts.isPropertyAccessExpression(node.expression)
        && ts.isMetaProperty(node.expression.expression)
        && node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword
        && node.expression.expression.name.text === "meta"
        && node.expression.name.text === "resolve"
      if (isDynamicImport || isRequireCall || isRequireResolve || isImportMetaResolve) {
        recordIfForbidden(node.arguments[0])
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

function collectSharedTypeScriptFiles(root: string, directory: string, out: string[] = []): string[] {
  if (!existsSync(directory)) return out
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) continue
      collectSharedTypeScriptFiles(root, fullPath, out)
      continue
    }
    if (!entry.isFile()) {
      if (!entry.isSymbolicLink()) continue
      const targetStat = statSync(fullPath, { throwIfNoEntry: false })
      if (!targetStat?.isFile()) continue
    }
    if (!SCANNED_EXT_RE.test(entry.name)) continue
    out.push(relative(root, fullPath).replaceAll("\\", "/"))
  }
  return out
}

export function validateSharedExtensionlessImports(
  root: string,
  sourcesOverride?: readonly SyntheticSharedSourceFile[],
): ExtensionlessImportReport {
  const violations: ExtensionlessImportViolation[] = []
  if (sourcesOverride) {
    const sorted = [...sourcesOverride].sort((left, right) => compareCodePoint(left.file, right.file))
    for (const item of sorted) {
      violations.push(...findRelativeJsSpecifiersInSource(item.file, item.source))
    }
    return { scannedFileCount: sorted.length, violations }
  }

  const files = collectSharedTypeScriptFiles(root, resolve(root, SHARED_SOURCE_ROOT))
  files.sort(compareCodePoint)
  for (const relPath of files) {
    const content = readFileSync(resolve(root, relPath), "utf8")
    violations.push(...findRelativeJsSpecifiersInSource(relPath, content))
  }
  return { scannedFileCount: files.length, violations }
}
