import { readdirSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { collectCheckerFiles, discoverSelfTests } from "../../db-query-check/lib.mjs"
import { alookConfig } from "../../db-query-check/config.mjs"

const ROOT = resolve(import.meta.dirname, "../../..")
const LIB_ROOT = resolve(ROOT, "src/db-query-check")
const SKIPPED_DIRS = new Set(["node_modules", "dist", ".turbo", "coverage"])

const ALLOWED_EXTERNAL_SPECIFIER_PATTERNS = [
  /^node:/,
  /^better-sqlite3$/,
  /^drizzle-orm(?:\/.*)?$/,
  /^typescript$/,
  /^vitest(?:\/.*)?$/,
  /^better-auth(?:\/.*)?$/,
  /^@better-auth\/.+$/,
  /^kysely(?:\/.*)?$/,
]

const FORBIDDEN_LITERALS = [
  "src/shared",
  "src/web",
  "src/api",
  "src/ws-do",
  "src/email-worker",
  "src/queue-worker",
  "src/daemon",
  "src/app",
  "scripts/db-query-check",
  "changed-scopes",
  "workspace-packages",
  "@alook/",
  "alook.",
  "alook-",
  "ALOOK_",
  "community_",
]

function collectSourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out)
      continue
    }
    if (/\.(?:mjs|cjs|js|mts|cts|ts)$/.test(entry.name)) {
      out.push(fullPath)
    }
  }
  return out.sort()
}

function isInsideLibRoot(targetPath: string): boolean {
  const rel = relative(LIB_ROOT, targetPath).replaceAll("\\", "/")
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
}

function validateModuleSpecifier(
  filePath: string,
  specifier: string,
  kind: string,
  violations: string[],
): void {
  const relFile = relative(ROOT, filePath).replaceAll("\\", "/")
  if (specifier.startsWith("@alook/")) {
    violations.push(`${relFile}: forbidden internal workspace ${kind} "${specifier}"`)
    return
  }
  if (specifier.startsWith(".")) {
    const resolved = resolve(dirname(filePath), specifier)
    if (!isInsideLibRoot(resolved)) {
      violations.push(`${relFile}: ${kind} "${specifier}" escapes src/db-query-check/`)
    }
    return
  }
  if (!ALLOWED_EXTERNAL_SPECIFIER_PATTERNS.some((pattern) => pattern.test(specifier))) {
    violations.push(`${relFile}: disallowed external ${kind} "${specifier}"`)
  }
}

function validateUrlEscape(
  filePath: string,
  urlLiteral: string,
  hasImportMetaBase: boolean,
  violations: string[],
): void {
  const relFile = relative(ROOT, filePath).replaceAll("\\", "/")
  let parsed: URL
  try {
    parsed = hasImportMetaBase
      ? new URL(urlLiteral, pathToFileURL(filePath))
      : new URL(urlLiteral)
  } catch {
    return
  }
  if (parsed.protocol !== "file:") return
  let resolved: string
  try {
    resolved = fileURLToPath(parsed)
  } catch {
    violations.push(`${relFile}: new URL("${urlLiteral}"${hasImportMetaBase ? ", import.meta.url" : ""}) escapes src/db-query-check/ (invalid or non-local file URL)`)
    return
  }
  if (!isInsideLibRoot(resolved)) {
    violations.push(`${relFile}: new URL("${urlLiteral}"${hasImportMetaBase ? ", import.meta.url" : ""}) escapes src/db-query-check/`)
  }
}

function inspectSourceTextAst(filePath: string, sourceText: string): string[] {
  const relFile = relative(ROOT, filePath).replaceAll("\\", "/")
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
  const violations: string[] = []

  const checkLiteralText = (text: string, node: ts.Node) => {
    const unescaped = text.replaceAll("\\/", "/")
    for (const forbidden of FORBIDDEN_LITERALS) {
      if (text.includes(forbidden) || unescaped.includes(forbidden)) {
        const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
        violations.push(`${relFile}:${line}: forbidden Alook reference literal "${forbidden}"`)
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      validateModuleSpecifier(filePath, node.moduleSpecifier.text, "import", violations)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      validateModuleSpecifier(filePath, node.moduleSpecifier.text, "re-export", violations)
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0]
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && arg0 && ts.isStringLiteralLike(arg0)) {
        validateModuleSpecifier(filePath, arg0.text, "dynamic import", violations)
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require" && arg0 && ts.isStringLiteralLike(arg0)) {
        validateModuleSpecifier(filePath, arg0.text, "require", violations)
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "createRequire" && arg0 && ts.isStringLiteralLike(arg0)) {
        if (arg0.text.startsWith(".")) {
          const resolved = resolve(dirname(filePath), arg0.text)
          if (!isInsideLibRoot(resolved)) {
            violations.push(`${relFile}: createRequire("${arg0.text}") escapes src/db-query-check/`)
          }
        }
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL") {
      const arg0 = node.arguments?.[0]
      const arg1 = node.arguments?.[1]
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        const hasImportMetaBase = Boolean(arg1 && arg1.getText(sourceFile) === "import.meta.url")
        if (hasImportMetaBase || arg0.text.startsWith("file:")) {
          validateUrlEscape(filePath, arg0.text, hasImportMetaBase, violations)
        }
      }
    }

    if (
      ts.isStringLiteral(node)
      || ts.isNoSubstitutionTemplateLiteral(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
      || ts.isRegularExpressionLiteral(node)
    ) {
      checkLiteralText(node.text, node)
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

function inspectFileAst(filePath: string): string[] {
  return inspectSourceTextAst(filePath, readFileSync(filePath, "utf8"))
}

describe("db-query-check library boundary contract", () => {
  it("keeps all files under src/db-query-check/** 100% free of escaping imports and Alook-specific literals", () => {
    const files = collectSourceFiles(LIB_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(21)
    expect(files.some((file) => relative(LIB_ROOT, file) === "eslint.config.mjs")).toBe(true)
    const violations = files.flatMap((file) => inspectFileAst(file))
    expect(violations).toEqual([])
  })

  it("rejects RegExp literal leaks and file:// URL escapes in AST inspection", () => {
    const syntheticFile = resolve(LIB_ROOT, "src/synthetic-probe.mjs")
    const regexViolations = inspectSourceTextAst(
      syntheticFile,
      `export const badTable = /community_message/i; export const badPath = /^src\\/web\\//;`,
    )
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "community_"'))).toBe(true)
    expect(regexViolations.some((v) => v.includes('forbidden Alook reference literal "src/web"'))).toBe(true)

    const urlViolations = inspectSourceTextAst(
      syntheticFile,
      `export const u1 = new URL('file:///etc/passwd', import.meta.url); export const u2 = new URL('file:///etc/hosts'); export const u3 = new URL('../../other.mjs', import.meta.url); export const u4 = new URL('file://remote-host/share/secret.mjs');`,
    )
    expect(urlViolations).toHaveLength(4)
    expect(urlViolations.every((v) => v.includes("escapes src/db-query-check/"))).toBe(true)
  })

  it("recursively discovers nested checker files and all core + Alook self-tests", () => {
    const checkerFiles = collectCheckerFiles(ROOT, alookConfig.cache)
    expect(checkerFiles).toContain("src/db-query-check/package.json")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/analyze.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/seek-risks.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/analyzer/planner-traps.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/harness/cache.mjs")
    expect(checkerFiles).toContain("src/db-query-check/src/harness/runner.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/config.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/lib.mjs")
    expect(checkerFiles).toContain("scripts/db-query-check/correlated-exists-ratchet.json")
    expect(checkerFiles).toContain("scripts/db-query-check/budgets/hot-path-budgets.ts")
    expect(checkerFiles).toContain("scripts/db-query-check/budgets/attention-passive-scaling.ts")
    expect(checkerFiles).toContain("scripts/db-query-check/regressions/historical-plans.test.mjs")

    const expectedCoreTests = readdirSync(resolve(ROOT, "src/db-query-check/test"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "src/db-query-check/test", name))
    const expectedAlookRegressions = readdirSync(resolve(ROOT, "scripts/db-query-check/regressions"))
      .filter((name) => name.endsWith(".test.mjs"))
      .map((name) => resolve(ROOT, "scripts/db-query-check/regressions", name))
    const discovered = discoverSelfTests(ROOT, alookConfig.selfTestDirs)

    expect(expectedCoreTests.length).toBeGreaterThanOrEqual(8)
    expect(expectedAlookRegressions.length).toBeGreaterThanOrEqual(3)
    expect(discovered).toEqual([...expectedCoreTests, ...expectedAlookRegressions].sort())
  })
})
