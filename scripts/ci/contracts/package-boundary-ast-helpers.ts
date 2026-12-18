import { readdirSync, readFileSync } from "node:fs"
import { dirname, isAbsolute, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const SKIPPED_DIRS = new Set(["node_modules", "dist", ".turbo", "coverage"])

export interface PackageBoundarySpec {
  rootDir: string
  libRoot: string
  libRelLabel: string
  allowedExternalPatterns: readonly RegExp[]
  forbiddenLiterals: readonly string[]
}

export function collectBoundarySourceFiles(directory: string, out: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name)) continue
    const fullPath = resolve(directory, entry.name)
    if (entry.isDirectory()) {
      collectBoundarySourceFiles(fullPath, out)
      continue
    }
    if (/\.(?:mjs|cjs|js|mts|cts|ts)$/.test(entry.name)) {
      out.push(fullPath)
    }
  }
  return out.sort()
}

export function createPackageBoundaryInspector(spec: PackageBoundarySpec) {
  const isInsideLibRoot = (targetPath: string): boolean => {
    const rel = relative(spec.libRoot, targetPath).replaceAll("\\", "/")
    return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel)
  }

  const validateModuleSpecifier = (
    filePath: string,
    specifier: string,
    kind: string,
    violations: string[],
  ): void => {
    const relFile = relative(spec.rootDir, filePath).replaceAll("\\", "/")
    if (specifier.startsWith("@alook/")) {
      violations.push(`${relFile}: forbidden internal workspace ${kind} "${specifier}"`)
      return
    }
    if (specifier.startsWith(".")) {
      const resolved = resolve(dirname(filePath), specifier)
      if (!isInsideLibRoot(resolved)) {
        violations.push(`${relFile}: ${kind} "${specifier}" escapes ${spec.libRelLabel}`)
      }
      return
    }
    if (!spec.allowedExternalPatterns.some((pattern) => pattern.test(specifier))) {
      violations.push(`${relFile}: disallowed external ${kind} "${specifier}"`)
    }
  }

  const validateUrlEscape = (
    filePath: string,
    urlLiteral: string,
    hasImportMetaBase: boolean,
    violations: string[],
  ): void => {
    const relFile = relative(spec.rootDir, filePath).replaceAll("\\", "/")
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
      violations.push(`${relFile}: new URL("${urlLiteral}"${hasImportMetaBase ? ", import.meta.url" : ""}) escapes ${spec.libRelLabel} (invalid or non-local file URL)`)
      return
    }
    if (!isInsideLibRoot(resolved)) {
      violations.push(`${relFile}: new URL("${urlLiteral}"${hasImportMetaBase ? ", import.meta.url" : ""}) escapes ${spec.libRelLabel}`)
    }
  }

  const inspectSourceTextAst = (filePath: string, sourceText: string): string[] => {
    const relFile = relative(spec.rootDir, filePath).replaceAll("\\", "/")
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
    const violations: string[] = []

    const checkLiteralText = (text: string, node: ts.Node) => {
      const unescaped = text.replaceAll("\\/", "/")
      for (const forbidden of spec.forbiddenLiterals) {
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
              violations.push(`${relFile}: createRequire("${arg0.text}") escapes ${spec.libRelLabel}`)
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

  return {
    inspectSourceTextAst,
    inspectFileAst: (filePath: string) => inspectSourceTextAst(filePath, readFileSync(filePath, "utf8")),
  }
}
