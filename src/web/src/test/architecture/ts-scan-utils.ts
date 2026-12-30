import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

export const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const sourceTextCache = new Map<string, string>()
const parsedFileCache = new Map<string, ts.SourceFile>()

const SKIPPED_PRODUCTION_DIRS = new Set([
  "test",
  "test-fixtures",
  "__tests__",
  "paraglide",
  ".next",
  "node_modules",
])

export function parseTsFixture(source: string, fileName = "fixture.ts"): ts.SourceFile {
  return ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  )
}

export function readSource(relativeFile: string): string {
  const cached = sourceTextCache.get(relativeFile)
  if (cached !== undefined) return cached
  const content = readFileSync(path.join(SRC_ROOT, relativeFile), "utf8")
  sourceTextCache.set(relativeFile, content)
  return content
}

export function parseTs(relativeFile: string): ts.SourceFile {
  const cached = parsedFileCache.get(relativeFile)
  if (cached) return cached
  const fullPath = path.join(SRC_ROOT, relativeFile)
  const sf = parseTsFixture(readSource(relativeFile), fullPath)
  parsedFileCache.set(relativeFile, sf)
  return sf
}

function collectProductionTs(dir: string, out: string[], baseDir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIPPED_PRODUCTION_DIRS.has(entry.name)) {
        collectProductionTs(full, out, baseDir)
      }
      continue
    }
    if (
      /\.(?:ts|tsx)$/.test(entry.name)
      && !/\.(?:test|spec|stories)\./.test(entry.name)
      && !entry.name.endsWith(".d.ts")
    ) {
      out.push(path.relative(baseDir, full).replaceAll("\\", "/"))
    }
  }
}

export function walkProductionTs(dir: string, out: string[] = [], baseDir = SRC_ROOT): string[] {
  collectProductionTs(dir, out, baseDir)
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

export function jsxTagName(tagName: ts.JsxTagNameExpression): string {
  if (ts.isIdentifier(tagName)) return tagName.text
  if (ts.isPropertyAccessExpression(tagName)) return `${jsxTagName(tagName.expression)}.${tagName.name.text}`
  return ""
}

export function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

export function staticStringAttr(attr: ts.JsxAttribute | undefined): string | null {
  if (!attr?.initializer) return null
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapTsExpression(attr.initializer.expression)
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  }
  return null
}

export function resolveImportedConst(
  importerRel: string,
  identName: string,
  sf: ts.SourceFile,
): { init: ts.Expression; file: string } | null {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.name.text !== identName) continue
      const exportedName = element.propertyName ? element.propertyName.text : element.name.text
      const targetRel = resolveRelativeModule(importerRel, stmt.moduleSpecifier.text)
      if (!targetRel) return null
      const targetSf = parseTs(targetRel)
      for (const targetStmt of targetSf.statements) {
        if (!ts.isVariableStatement(targetStmt)) continue
        for (const decl of targetStmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === exportedName && decl.initializer) {
            return { init: decl.initializer, file: targetRel }
          }
        }
      }
    }
  }
  return null
}

export function resolveIdentifierInit(
  ident: ts.Identifier,
  fileRel: string,
): { init: ts.Expression; file: string } | null {
  const local = findConstInit(ident.text, ident)
  if (local && !local.destructuredProp) return { init: local.init, file: fileRel }
  return fileRel ? resolveImportedConst(fileRel, ident.text, ident.getSourceFile()) : null
}

export function splitVariantAndUtility(token: string): { variants: string[]; utility: string } {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === "[") depth += 1
    else if (ch === "]") depth = Math.max(0, depth - 1)
    else if (ch === ":" && depth === 0) {
      parts.push(token.slice(start, i))
      start = i + 1
    }
  }
  const utility = token.slice(start).replace(/^!/, "").replace(/!$/, "")
  return { variants: parts, utility }
}

export interface ClassExprSink {
  strings?: string[]
  moduleImports?: Map<string, string>
  moduleRefs?: Array<{ cssFile: string; cssClass: string }>
}

export function walkClassExpr(
  node: ts.Node,
  fileRel: string,
  sink: ClassExprSink,
  visited = new Set<string>(),
): void {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    sink.strings?.push(node.text)
    return
  }
  if (ts.isTemplateExpression(node)) {
    sink.strings?.push(node.head.text)
    for (const span of node.templateSpans) {
      walkClassExpr(span.expression, fileRel, sink, visited)
      sink.strings?.push(span.literal.text)
    }
    return
  }
  if (ts.isJsxExpression(node) && node.expression) {
    walkClassExpr(node.expression, fileRel, sink, visited)
    return
  }
  if (ts.isExpression(node)) {
    const unwrapped = unwrapTsExpression(node)
    if (unwrapped !== node) {
      walkClassExpr(unwrapped, fileRel, sink, visited)
      return
    }
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const el of node.elements) {
      walkClassExpr(ts.isSpreadElement(el) ? el.expression : el, fileRel, sink, visited)
    }
    return
  }
  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isSpreadAssignment(prop)) {
        walkClassExpr(prop.expression, fileRel, sink, visited)
      } else if (ts.isPropertyAssignment(prop)) {
        if (ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name)) {
          sink.strings?.push(prop.name.text)
        } else if (ts.isComputedPropertyName(prop.name)) {
          walkClassExpr(prop.name.expression, fileRel, sink, visited)
        }
      }
    }
    return
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const cssFile = sink.moduleImports?.get(node.expression.text)
    if (cssFile) sink.moduleRefs?.push({ cssFile, cssClass: node.name.text })
    return
  }
  if (ts.isElementAccessExpression(node)) {
    const obj = unwrapTsExpression(node.expression)
    const arg = node.argumentExpression ? unwrapTsExpression(node.argumentExpression) : null
    if (ts.isIdentifier(obj)) {
      const cssFile = sink.moduleImports?.get(obj.text)
      if (cssFile) {
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          sink.moduleRefs?.push({ cssFile, cssClass: arg.text })
        }
        return
      }
      const key = `${fileRel}:map:${obj.text}`
      if (!visited.has(key)) {
        visited.add(key)
        const resolved = resolveIdentifierInit(obj, fileRel)
        if (resolved) {
          const mapInit = unwrapTsExpression(resolved.init)
          if (ts.isObjectLiteralExpression(mapInit)) {
            const staticKey = arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))
              ? arg.text
              : null
            for (const prop of mapInit.properties) {
              if (!ts.isPropertyAssignment(prop)) continue
              const propKey = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
                ? prop.name.text
                : null
              if (!staticKey || propKey === staticKey) {
                walkClassExpr(prop.initializer, resolved.file, sink, visited)
              }
            }
          } else {
            walkClassExpr(mapInit, resolved.file, sink, visited)
          }
        }
      }
    } else if (ts.isArrayLiteralExpression(obj)) {
      walkClassExpr(obj, fileRel, sink, visited)
    }
    return
  }
  if (ts.isConditionalExpression(node)) {
    walkClassExpr(node.whenTrue, fileRel, sink, visited)
    walkClassExpr(node.whenFalse, fileRel, sink, visited)
    return
  }
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      walkClassExpr(node.right, fileRel, sink, visited)
      return
    }
    walkClassExpr(node.left, fileRel, sink, visited)
    walkClassExpr(node.right, fileRel, sink, visited)
    return
  }
  if (ts.isCallExpression(node)) {
    if (ts.isIdentifier(node.expression)) {
      const callee = node.expression.text
      if (callee === "cn" || callee === "clsx" || callee === "twMerge") {
        for (const arg of node.arguments) walkClassExpr(arg, fileRel, sink, visited)
      }
    } else if (
      ts.isPropertyAccessExpression(node.expression)
      && (node.expression.name.text === "join" || node.expression.name.text === "filter")
    ) {
      walkClassExpr(node.expression.expression, fileRel, sink, visited)
    }
    return
  }
  if (ts.isIdentifier(node)) {
    const key = `${fileRel}:${node.text}`
    if (visited.has(key)) return
    visited.add(key)
    const resolved = resolveIdentifierInit(node, fileRel)
    if (resolved) walkClassExpr(resolved.init, resolved.file, sink, visited)
  }
}

export function extractClassStrings(node: ts.Node, fileRel: string): string[] {
  const strings: string[] = []
  walkClassExpr(node, fileRel, { strings })
  return strings
}
