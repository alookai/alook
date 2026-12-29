import { existsSync, readFileSync } from "node:fs"
import { dirname, relative, resolve } from "node:path"
import ts from "typescript"
import {
  collectMatchingFiles,
  compareCodePoint,
  DEFAULT_SCAN_SKIP_DIRS,
  isProductionSourcePath,
  lineOf,
  scriptKindFor,
  toPosix,
  unwrap,
} from "./ast-scan-helpers"

export interface MessagePreviewHygieneViolation {
  file: string
  line: number
  rule:
    | "zero-zod-preview-core"
    | "zero-remark-preview-surface"
    | "no-direct-inline-quote-preview"
    | "no-adhoc-preview-stripper"
    | "no-raw-content-preview-slice"
    | "no-preview-drop-attachments"
  detail: string
}

export interface MessagePreviewHygieneReport {
  scannedFiles: number
  checkedZeroZodEntries: string[]
  checkedZeroRemarkEntries: string[]
  violations: MessagePreviewHygieneViolation[]
}

const ZERO_ZOD_PREVIEW_ENTRIES = [
  "src/shared/src/lib/message-preview-core.ts",
  "src/shared/src/lib/message-preview-fast.ts",
  "src/shared/src/lib/plain-message-preview.ts",
  "src/shared/src/lib/notification-preview.ts",
  "src/shared/src/lib/katex-preview.ts",
] as const

const ZERO_REMARK_PREVIEW_ENTRIES = [
  "src/shared/src/community/forward.ts",
  "src/shared/src/lib/plain-message-preview.ts",
] as const

const SCANNED_PACKAGE_DIRS = [
  "src/shared/src",
  "src/web/src",
  "src/api/src",
  "src/queue-worker/src",
] as const

const CANONICAL_PREVIEW_IMPL_FILES = new Set([
  "src/shared/src/lib/message-preview.ts",
  "src/shared/src/lib/message-preview-core.ts",
  "src/shared/src/lib/message-preview-fast.ts",
  "src/shared/src/lib/plain-message-preview.ts",
  "src/shared/src/lib/notification-preview.ts",
  "src/shared/src/lib/katex-preview.ts",
  "src/shared/src/lib/chat-markdown-scan.ts",
  "src/shared/src/lib/chat-markdown.ts",
  "src/shared/src/lib/chat-syntax-plugin.ts",
  "src/shared/src/lib/inline-quote-syntax.ts",
  "src/shared/src/lib/spoiler-syntax.ts",
])

const PREVIEW_FUNCTION_NAME_RE =
  /(?:preview|snippet|excerpt|summary|summarize|extracttitle|threadname|tasktitle|taskplain)/i
const ADHOC_MARKDOWN_STRIP_PATTERNS = [
  /\\\[.*\\\]\\\(/,
  /#\\d\{4/,
  /\(\?:\\\*\\\*\|__\|~~\|`\)/,
  /\\\*\\\*/,
]
const WHITESPACE_COLLAPSE_RE = /^\/\\s\+\/[a-z]*$/

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name) return false
  const bindings = clause.namedBindings
  if (!bindings || ts.isNamespaceImport(bindings)) return false
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly)
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true
  const clause = node.exportClause
  if (!clause || !ts.isNamedExports(clause)) return false
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly)
}

function isZodSpecifier(specifier: string): boolean {
  return specifier === "zod" || specifier.startsWith("zod/")
}

function isRemarkSpecifier(specifier: string): boolean {
  return (
    specifier === "unified"
    || specifier.startsWith("remark-")
    || specifier.startsWith("mdast-")
    || specifier === "micromark"
    || specifier === "decode-named-character-reference"
  )
}

function resolveLocalModule(
  root: string,
  fromRelPath: string,
  specifier: string,
  virtualFiles?: Readonly<Record<string, string>>,
): string | null {
  if (!specifier.startsWith(".")) return null
  const baseDir = dirname(resolve(root, fromRelPath))
  const rawTarget = resolve(baseDir, specifier)
  const candidates = [
    rawTarget,
    `${rawTarget}.ts`,
    `${rawTarget}.tsx`,
    `${rawTarget}.mts`,
    `${rawTarget}.js`,
    resolve(rawTarget, "index.ts"),
    resolve(rawTarget, "index.tsx"),
  ]
  for (const candidate of candidates) {
    const rel = toPosix(relative(root, candidate))
    if (virtualFiles) {
      if (Object.hasOwn(virtualFiles, rel)) return rel
      continue
    }
    if (existsSync(candidate)) return rel
  }
  return null
}

function extractValueSpecifiers(sf: ts.SourceFile): Array<{ specifier: string; line: number }> {
  const out: Array<{ specifier: string; line: number }> = []
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyImportDeclaration(node)) {
        out.push({ specifier: node.moduleSpecifier.text, line: lineOf(sf, node) })
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyExportDeclaration(node)) {
        out.push({ specifier: node.moduleSpecifier.text, line: lineOf(sf, node) })
      }
    } else if (ts.isCallExpression(node)) {
      const arg0 = node.arguments[0]
      if (arg0 && ts.isStringLiteralLike(arg0)) {
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword
          || (ts.isIdentifier(node.expression) && node.expression.text === "require")
        ) {
          out.push({ specifier: arg0.text, line: lineOf(sf, node) })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

function checkTransitiveForbiddenSpecifiers(
  root: string,
  entries: readonly string[],
  isForbidden: (specifier: string) => boolean,
  rule: "zero-zod-preview-core" | "zero-remark-preview-surface",
  label: string,
  virtualFiles?: Readonly<Record<string, string>>,
): MessagePreviewHygieneViolation[] {
  const violations: MessagePreviewHygieneViolation[] = []

  const readModule = (relPath: string): string | null => {
    if (virtualFiles) return virtualFiles[relPath] ?? null
    const full = resolve(root, relPath)
    return existsSync(full) ? readFileSync(full, "utf8") : null
  }

  for (const entry of entries) {
    const visited = new Set<string>()
    const queue: Array<{ file: string; chain: string[] }> = [{ file: entry, chain: [entry] }]
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current.file)) continue
      visited.add(current.file)
      const source = readModule(current.file)
      if (source === null) continue
      const sf = ts.createSourceFile(
        current.file,
        source,
        ts.ScriptTarget.Latest,
        true,
        scriptKindFor(current.file),
      )
      for (const dep of extractValueSpecifiers(sf)) {
        if (isForbidden(dep.specifier)) {
          violations.push({
            file: current.file,
            line: dep.line,
            rule,
            detail: `${label} (${current.chain.join(" -> ")}) must not import "${dep.specifier}"`,
          })
          continue
        }
        const resolved = resolveLocalModule(root, current.file, dep.specifier, virtualFiles)
        if (resolved && !visited.has(resolved)) {
          queue.push({ file: resolved, chain: [...current.chain, resolved] })
        }
      }
    }
  }
  return violations
}

function getEnclosingFunctionName(node: ts.Node): string | null {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) return cur.name.text
    if (ts.isMethodDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text
    if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name)) return cur.name.text
    cur = cur.parent
  }
  return null
}

function rootDotContentObject(expr: ts.Expression): string | null {
  const unwrapped = unwrap(expr)
  if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "content") {
    return unwrapped.expression.getText()
  }
  if (ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression)) {
    return rootDotContentObject(unwrapped.expression.expression)
  }
  return null
}

function checkPreviewDroppingAttachments(
  sf: ts.SourceFile,
  relPath: string,
  call: ts.CallExpression,
  sourceText: string,
  violations: MessagePreviewHygieneViolation[],
): void {
  const callee = call.expression
  const calleeName = ts.isIdentifier(callee) ? callee.text : null
  if (calleeName !== "messagePreviewText" && calleeName !== "messagePreview") return
  const arg0 = call.arguments[0]
  if (!arg0) return
  const unwrapped = unwrap(arg0)

  if (ts.isConditionalExpression(unwrapped)) {
    const branches = [unwrap(unwrapped.whenTrue), unwrap(unwrapped.whenFalse)]
    const hasContentOnlyObject = branches.some((branch) => {
      if (!ts.isObjectLiteralExpression(branch)) return false
      const keys = branch.properties
        .filter((prop): prop is ts.PropertyAssignment | ts.ShorthandPropertyAssignment =>
          ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
        .map((prop) => prop.name.getText(sf))
      return keys.length === 1 && keys[0] === "content"
    })
    const hasDirectIdentifier = branches.some((branch) => ts.isIdentifier(branch))
    if (hasContentOnlyObject && hasDirectIdentifier) {
      violations.push({
        file: relPath,
        line: lineOf(sf, call),
        rule: "no-preview-drop-attachments",
        detail: `${calleeName}() must pass the full message object instead of stripping attachments/embeds via { content }`,
      })
      return
    }
  }

  if (ts.isObjectLiteralExpression(unwrapped)) {
    const hasSpread = unwrapped.properties.some((prop) => ts.isSpreadAssignment(prop))
    if (hasSpread) return
    const propAssignments = unwrapped.properties.filter(
      (prop): prop is ts.PropertyAssignment => ts.isPropertyAssignment(prop),
    )
    const keys = propAssignments.map((prop) => prop.name.getText(sf))
    if (keys.length !== 1 || keys[0] !== "content") return
    const contentExpr = unwrap(propAssignments[0]!.initializer)
    if (ts.isPropertyAccessExpression(contentExpr) && contentExpr.name.text === "content") {
      const targetName = contentExpr.expression.getText(sf)
      if (
        sourceText.includes(`${targetName}.attachments`)
        || sourceText.includes(`${targetName}?.attachments`)
      ) {
        violations.push({
          file: relPath,
          line: lineOf(sf, call),
          rule: "no-preview-drop-attachments",
          detail: `${calleeName}({ content: ${targetName}.content }) drops ${targetName}.attachments; pass ${targetName} directly`,
        })
      }
    }
  }
}

export function inspectPreviewHygieneSource(
  relPath: string,
  sourceText: string,
): MessagePreviewHygieneViolation[] {
  const sf = ts.createSourceFile(
    relPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(relPath),
  )
  const violations: MessagePreviewHygieneViolation[] = []
  const isSharedLib = relPath.startsWith("src/shared/src/lib/")
  const isCanonicalImpl = CANONICAL_PREVIEW_IMPL_FILES.has(relPath)
  const isWebComponent = relPath.startsWith("src/web/src/components/")

  const visit = (node: ts.Node) => {
    if (!isSharedLib) {
      if (ts.isImportSpecifier(node) && node.name.text === "replaceInlineQuotesForPreview") {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "no-direct-inline-quote-preview",
          detail: "Do not import replaceInlineQuotesForPreview outside src/shared/src/lib/; use messagePreviewText / sanitizeInlinePreviewMarkup",
        })
      } else if (
        ts.isCallExpression(node)
        && ts.isIdentifier(node.expression)
        && node.expression.text === "replaceInlineQuotesForPreview"
      ) {
        violations.push({
          file: relPath,
          line: lineOf(sf, node),
          rule: "no-direct-inline-quote-preview",
          detail: "Do not call replaceInlineQuotesForPreview outside src/shared/src/lib/; use the shared preview pipeline",
        })
      }
    }

    if (!isCanonicalImpl && ts.isCallExpression(node)) {
      checkPreviewDroppingAttachments(sf, relPath, node, sourceText, violations)

      if (ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text
        const fnName = getEnclosingFunctionName(node)
        const inPreviewFn = fnName !== null && PREVIEW_FUNCTION_NAME_RE.test(fnName)

        if (methodName === "replace" && inPreviewFn && node.arguments.length >= 1) {
          const arg0 = unwrap(node.arguments[0]!)
          if (ts.isRegularExpressionLiteral(arg0)) {
            const rawRegex = arg0.getText(sf)
            if (ADHOC_MARKDOWN_STRIP_PATTERNS.some((pattern) => pattern.test(rawRegex))) {
              violations.push({
                file: relPath,
                line: lineOf(sf, node),
                rule: "no-adhoc-preview-stripper",
                detail: `Ad-hoc preview regex stripper ${rawRegex} inside ${fnName}(); route through @alook/shared preview pipeline`,
              })
            }
          }
        }

        if (methodName === "replace" && node.arguments.length >= 1) {
          const arg0 = unwrap(node.arguments[0]!)
          if (ts.isRegularExpressionLiteral(arg0) && WHITESPACE_COLLAPSE_RE.test(arg0.getText(sf))) {
            const obj = rootDotContentObject(node.expression.expression)
            if (obj && (isWebComponent || inPreviewFn)) {
              violations.push({
                file: relPath,
                line: lineOf(sf, node),
                rule: "no-raw-content-preview-slice",
                detail: `Raw ${obj}.content whitespace collapse leaks custom syntax; route through @alook/shared preview pipeline`,
              })
            }
          }
        }

        if (methodName === "slice" && (isWebComponent || inPreviewFn)) {
          const obj = rootDotContentObject(node.expression.expression)
          if (obj) {
            violations.push({
              file: relPath,
              line: lineOf(sf, node),
              rule: "no-raw-content-preview-slice",
              detail: `Raw ${obj}.content.slice() clips mid-token and leaks custom syntax; route through @alook/shared preview pipeline`,
            })
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

export function scanMessagePreviewHygiene(
  root: string,
  virtualFiles?: Readonly<Record<string, string>>,
  zeroZodEntries: readonly string[] = ZERO_ZOD_PREVIEW_ENTRIES,
  zeroRemarkEntries: readonly string[] = ZERO_REMARK_PREVIEW_ENTRIES,
): MessagePreviewHygieneReport {
  const violations: MessagePreviewHygieneViolation[] = []
  violations.push(
    ...checkTransitiveForbiddenSpecifiers(
      root,
      zeroZodEntries,
      isZodSpecifier,
      "zero-zod-preview-core",
      "Zero-zod preview graph",
      virtualFiles,
    ),
  )
  violations.push(
    ...checkTransitiveForbiddenSpecifiers(
      root,
      zeroRemarkEntries,
      isRemarkSpecifier,
      "zero-remark-preview-surface",
      "Zero-remark SDK/SW preview graph",
      virtualFiles,
    ),
  )

  const files = virtualFiles
    ? Object.keys(virtualFiles)
        .filter((file) =>
          SCANNED_PACKAGE_DIRS.some((dir) => file.startsWith(`${dir}/`))
          && isProductionSourcePath(file))
        .sort(compareCodePoint)
    : SCANNED_PACKAGE_DIRS.flatMap((dir) =>
        collectMatchingFiles(root, resolve(root, dir), isProductionSourcePath, DEFAULT_SCAN_SKIP_DIRS),
      ).sort(compareCodePoint)

  for (const relPath of files) {
    const sourceText = virtualFiles ? virtualFiles[relPath]! : readFileSync(resolve(root, relPath), "utf8")
    violations.push(...inspectPreviewHygieneSource(relPath, sourceText))
  }

  return {
    scannedFiles: files.length,
    checkedZeroZodEntries: [...zeroZodEntries],
    checkedZeroRemarkEntries: [...zeroRemarkEntries],
    violations,
  }
}
