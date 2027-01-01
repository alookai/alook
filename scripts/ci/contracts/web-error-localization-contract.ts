import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  TEST_FILE_RE,
  lineOf,
  propName,
  scriptKindFor,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export interface WebErrorLocalizationReport {
  scannedFileCount: number
  zodMessageViolations: string[]
  errorsIsolationViolations: string[]
  violations: string[]
}

export const WEB_ERRORS_FILE = "src/web/src/lib/errors.ts"
export const MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS = 15

const PARAGLIDE_BARREL = "#paraglide/messages"
const PARAGLIDE_LEAF_PREFIX = "#paraglide/messages/"
const ZOD_PREFILTER_RE = /\.(?:issues|errors)\b/
const ISSUE_ARRAY_PROPS = new Set(["issues", "errors"])
const ISSUE_CALLBACK_METHODS = new Set(["map", "find", "forEach", "flatMap", "filter", "some", "every"])
const FORBIDDEN_ERRORS_IMPORT_PREFIXES = [
  "@/components/",
  "@/hooks/",
  "@/stores/",
  "@/lib/community/",
] as const
const FORBIDDEN_ERRORS_EXACT_IMPORTS = new Set(["zod", "sonner"])

function isProductionWebTsFile(relPath: string, fileName: string): boolean {
  if (!/\.tsx?$/.test(fileName) || fileName.endsWith(".d.ts")) return false
  if (TEST_FILE_RE.test(fileName) || /\.stories\.tsx?$/.test(fileName)) return false
  return !relPath.includes("/test/") && !relPath.includes("/__tests__/") && !relPath.includes("/test-runtime/")
}

function isIssueArrayAccess(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return ts.isPropertyAccessExpression(inner) && ISSUE_ARRAY_PROPS.has(inner.name.text)
}

function isIndexedIssueElement(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (ts.isElementAccessExpression(inner) && isIssueArrayAccess(inner.expression)) {
    return true
  }
  if (
    ts.isCallExpression(inner)
    && ts.isPropertyAccessExpression(inner.expression)
    && inner.expression.name.text === "at"
    && isIssueArrayAccess(inner.expression.expression)
  ) {
    return true
  }
  return false
}

function destructuresMessageParam(pattern: ts.BindingName): boolean {
  if (!ts.isObjectBindingPattern(pattern)) return false
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) continue
    const key = el.propertyName
      ? propName(el.propertyName)
      : (ts.isIdentifier(el.name) ? el.name.text : undefined)
    if (key === "message") return true
  }
  return false
}

function bodyReadsMessageProperty(body: ts.Node, paramName: string): ts.Node | null {
  let hit: ts.Node | null = null
  const visit = (node: ts.Node): void => {
    if (hit) return
    if (
      ts.isPropertyAccessExpression(node)
      && node.name.text === "message"
      && ts.isIdentifier(unwrap(node.expression))
      && (unwrap(node.expression) as ts.Identifier).text === paramName
    ) {
      hit = node
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(body)
  return hit
}

export function scanZodRawMessageInSource(file: string, source: string): string[] {
  if (!ZOD_PREFILTER_RE.test(source)) return []
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const violations: string[] = []

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "message") {
      if (isIndexedIssueElement(node.expression)) {
        violations.push(
          `${file}:${lineOf(sf, node)} reads raw Zod ".message" from issue array; `
          + "map Zod issues structurally via issue.path/issue.code to localized Paraglide copy.",
        )
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && ISSUE_CALLBACK_METHODS.has(node.expression.name.text)
      && isIssueArrayAccess(node.expression.expression)
    ) {
      const cb = node.arguments[0]
      if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.parameters[0]) {
        const firstParam = cb.parameters[0].name
        if (destructuresMessageParam(firstParam)) {
          violations.push(
            `${file}:${lineOf(sf, firstParam)} destructures raw Zod issue "message"; `
            + "map Zod issues structurally via issue.path/issue.code to localized Paraglide copy.",
          )
        } else if (ts.isIdentifier(firstParam)) {
          const hit = bodyReadsMessageProperty(cb.body, firstParam.text)
          if (hit) {
            violations.push(
              `${file}:${lineOf(sf, hit)} reads raw Zod "${firstParam.text}.message" in callback; `
              + "map Zod issues structurally via issue.path/issue.code to localized Paraglide copy.",
            )
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

export function scanWebErrorsIsolationInSource(
  source: string,
  file = WEB_ERRORS_FILE,
): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const violations: string[] = []
  let leafMessageImportCount = 0

  const checkSpecifier = (node: ts.Node, spec: string): void => {
    if (spec === PARAGLIDE_BARREL) {
      violations.push(
        `${file}:${lineOf(sf, node)} imports barrel "${PARAGLIDE_BARREL}"; `
        + `use leaf "#paraglide/messages/<key>" imports (<= ${MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS}).`,
      )
      return
    }
    if (spec.startsWith(PARAGLIDE_LEAF_PREFIX)) {
      leafMessageImportCount += 1
      return
    }
    if (FORBIDDEN_ERRORS_EXACT_IMPORTS.has(spec) || spec.startsWith("zod/")) {
      violations.push(
        `${file}:${lineOf(sf, node)} imports forbidden package "${spec}"; `
        + "keep lib/errors.ts zero-Zod and UI-framework-free.",
      )
      return
    }
    if (FORBIDDEN_ERRORS_IMPORT_PREFIXES.some((prefix) => spec.startsWith(prefix))) {
      violations.push(
        `${file}:${lineOf(sf, node)} imports feature module "${spec}"; `
        + "pass lazy FeatureErrorMap from callers to keep boot chunks clean.",
      )
      return
    }
    if (spec.includes("error-map")) {
      violations.push(
        `${file}:${lineOf(sf, node)} imports feature error map "${spec}"; `
        + "keep feature error maps lazy in caller modules.",
      )
    }
  }

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      checkSpecifier(node, node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]
      && ts.isStringLiteralLike(node.arguments[0])
    ) {
      checkSpecifier(node, node.arguments[0].text)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)

  if (leafMessageImportCount > MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS) {
    violations.push(
      `${file} imports ${leafMessageImportCount} leaf Paraglide messages `
      + `(max ${MAX_WEB_ERRORS_LEAF_MESSAGE_IMPORTS}); move domain messages into lazy FeatureErrorMap modules.`,
    )
  }

  return violations
}

export function validateWebErrorLocalization(
  rootDir: string,
  options?: {
    filesOverride?: ReadonlyArray<{ file: string; source: string }>
    errorsSourceOverride?: string
  },
): WebErrorLocalizationReport {
  const files = options?.filesOverride ?? walkRepoFiles(
    rootDir,
    ["src/web/src"],
    isProductionWebTsFile,
  )
  const zodMessageViolations: string[] = []
  for (const { file, source } of files) {
    zodMessageViolations.push(...scanZodRawMessageInSource(file, source))
  }
  const errorsSource = options?.errorsSourceOverride
    ?? readFileSync(resolve(rootDir, WEB_ERRORS_FILE), "utf8")
  const errorsIsolationViolations = scanWebErrorsIsolationInSource(errorsSource, WEB_ERRORS_FILE)

  return {
    scannedFileCount: files.length,
    zodMessageViolations,
    errorsIsolationViolations,
    violations: [...zodMessageViolations, ...errorsIsolationViolations],
  }
}
