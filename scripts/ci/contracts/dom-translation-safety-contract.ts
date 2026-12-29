import ts from "typescript"
import {
  TEST_FILE_RE,
  lineOf,
  scriptKindFor,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export type DomTranslationSafetyRule =
  | "no-keyed-provider"
  | "no-conditional-bare-text"
  | "no-mixed-element-text-ternary"
  | "no-bare-text-after-dynamic-jsx"
  | "no-bare-text-before-conditional-jsx"
  | "no-split-word-empty-ternary"

export interface DomTranslationSafetyViolation {
  readonly file: string
  readonly line: number
  readonly rule: DomTranslationSafetyRule
  readonly detail: string
}

export interface DomTranslationSafetyReport {
  readonly scannedFileCount: number
  readonly violations: readonly DomTranslationSafetyViolation[]
  readonly unusedAllowlistEntries: readonly string[]
}

const KEYED_PROVIDER_TAG_RE = /(?:Provider|Context)$/

/**
 * Sole approved post-auth keyed Provider: only mounted under
 * `<CommunityShell key={currentUser.id}>` after authentication resolves,
 * never transitioning `pending -> guest` on public routes.
 */
const ALLOWED_KEYED_PROVIDERS: ReadonlySet<string> = new Set([
  "src/web/src/app/c/query-provider.tsx::ScopedQueryProvider",
])

/** Subtrees browser translators skip (or that hold non-HTML/non-translated text). */
const NON_TRANSLATED_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "code",
  "pre",
  "option",
  "title",
  "textarea",
  "script",
  "style",
])

const SCAN_ROOTS = ["src/web/src"] as const

function isProductionTsxFile(relPath: string, fileName: string): boolean {
  if (!fileName.endsWith(".tsx")) return false
  if (TEST_FILE_RE.test(fileName) || fileName.endsWith(".stories.tsx")) return false
  if (relPath.includes("/test/") || relPath.includes("/__tests__/")) return false
  return true
}

function getTagName(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement, sf: ts.SourceFile): string {
  return opening.tagName.getText(sf)
}

function getJsxAttr(
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  attrName: string,
  sf: ts.SourceFile,
): ts.JsxAttribute | undefined {
  for (const prop of opening.attributes.properties) {
    if (ts.isJsxAttribute(prop) && prop.name.getText(sf) === attrName) {
      return prop
    }
  }
  return undefined
}

function hasTranslateNo(
  opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
  sf: ts.SourceFile,
): boolean {
  const attr = getJsxAttr(opening, "translate", sf)
  if (!attr?.initializer) return false
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text === "no"
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const inner = unwrap(attr.initializer.expression)
    return ts.isStringLiteral(inner) && inner.text === "no"
  }
  return false
}

function isStaticKeyAttr(attr: ts.JsxAttribute): boolean {
  if (!attr.initializer) return true
  if (ts.isStringLiteral(attr.initializer)) return true
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const inner = unwrap(attr.initializer.expression)
    return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) || ts.isNumericLiteral(inner)
  }
  return false
}

function isInsideListCallback(node: ts.Node): boolean {
  for (let cur: ts.Node | undefined = node.parent; cur; cur = cur.parent) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const call = cur.parent
      if (call && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression)) {
        const method = call.expression.name.text
        if (method === "map" || method === "flatMap") return true
      }
      return false
    }
    if (ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) return false
  }
  return false
}

function isJsxNode(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return (
    ts.isJsxElement(inner)
    || ts.isJsxSelfClosingElement(inner)
    || ts.isJsxFragment(inner)
  )
}

function isNullishLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return (
    inner.kind === ts.SyntaxKind.NullKeyword
    || inner.kind === ts.SyntaxKind.FalseKeyword
    || (ts.isIdentifier(inner) && inner.text === "undefined")
  )
}

interface ParaglideBindings {
  readonly namespaces: ReadonlySet<string>
  readonly namedKeys: ReadonlySet<string>
}

const PARAGLIDE_MESSAGES_SPECIFIER = "#paraglide/messages"
const PARAGLIDE_MESSAGE_MODULE_PREFIX = "#paraglide/messages/"

function collectParaglideBindings(sf: ts.SourceFile): ParaglideBindings {
  const namespaces = new Set<string>()
  const namedKeys = new Set<string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (spec !== PARAGLIDE_MESSAGES_SPECIFIER && !spec.startsWith(PARAGLIDE_MESSAGE_MODULE_PREFIX)) continue
    const clause = stmt.importClause
    if (!clause?.namedBindings || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
    if (ts.isNamespaceImport(clause.namedBindings)) {
      namespaces.add(clause.namedBindings.name.text)
    } else if (ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        if (!el.isTypeOnly) namedKeys.add(el.name.text)
      }
    }
  }
  return { namespaces, namedKeys }
}

function isParaglideMessageCall(expr: ts.Expression, bindings: ParaglideBindings): boolean {
  if (!ts.isCallExpression(expr)) return false
  const callee = unwrap(expr.expression)
  if (ts.isIdentifier(callee)) return bindings.namedKeys.has(callee.text)
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    return bindings.namespaces.has(callee.expression.text)
  }
  return false
}

function isTextLiteral(expr: ts.Expression, bindings: ParaglideBindings): boolean {
  const inner = unwrap(expr)
  return (
    ts.isStringLiteral(inner)
    || ts.isNoSubstitutionTemplateLiteral(inner)
    || ts.isTemplateExpression(inner)
    || ts.isNumericLiteral(inner)
    || isParaglideMessageCall(inner, bindings)
  )
}

function isEmptyStringLiteral(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return (
    (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))
    && inner.text === ""
  )
}

function isWhitespaceOnlyStringExpr(child: ts.JsxChild): boolean {
  if (!ts.isJsxExpression(child) || !child.expression) return false
  const inner = unwrap(child.expression)
  return (
    (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))
    && inner.text.trim() === ""
  )
}

function isNonEmptyJsxText(child: ts.JsxChild): boolean {
  return ts.isJsxText(child) && child.getText().trim().length > 0
}

function rightmostLogicalAnd(expr: ts.Expression): ts.Expression {
  let cur = unwrap(expr)
  while (
    ts.isBinaryExpression(cur)
    && cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    cur = unwrap(cur.right)
  }
  return cur
}

function isLogicalAnd(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  return (
    ts.isBinaryExpression(inner)
    && inner.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  )
}

function hasJsxBranch(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (isJsxNode(inner)) return true
  if (isLogicalAnd(inner)) return isJsxNode(rightmostLogicalAnd(inner))
  if (ts.isConditionalExpression(inner)) {
    return hasJsxBranch(inner.whenTrue) || hasJsxBranch(inner.whenFalse)
  }
  return false
}

function hasNullishBranch(expr: ts.Expression): boolean {
  const inner = unwrap(expr)
  if (isNullishLiteral(inner)) return true
  if (isLogicalAnd(inner)) return true
  if (ts.isConditionalExpression(inner)) {
    return hasNullishBranch(inner.whenTrue) || hasNullishBranch(inner.whenFalse)
  }
  return false
}

/** Conditional JSX that mounts/unmounts an element (`cond && <El/>` or `cond ? <El/> : ... : null`). */
function isConditionalMountJsx(child: ts.JsxChild): boolean {
  if (!ts.isJsxExpression(child) || !child.expression) return false
  const inner = unwrap(child.expression)
  return hasJsxBranch(inner) && hasNullishBranch(inner)
}

/** Conditional or swapping JSX element (`cond && <El/>`, `cond ? <A/> : <B/>`, `cond ? <A/> : null`). */
function isDynamicJsxElement(child: ts.JsxChild): boolean {
  if (!ts.isJsxExpression(child) || !child.expression) return false
  const inner = unwrap(child.expression)
  if (isLogicalAnd(inner)) {
    return isJsxNode(rightmostLogicalAnd(inner))
  }
  if (ts.isConditionalExpression(inner)) {
    return hasJsxBranch(inner)
  }
  return false
}

/** Bare text child that browser translators can replace with `<font>` and detach from parent. */
function isBareTextChild(child: ts.JsxChild, bindings: ParaglideBindings): boolean {
  if (isNonEmptyJsxText(child)) return true
  if (!ts.isJsxExpression(child) || !child.expression) return false
  if (isWhitespaceOnlyStringExpr(child)) return false
  const inner = unwrap(child.expression)
  if (isTextLiteral(inner, bindings)) return true
  if (
    ts.isConditionalExpression(inner)
    && isTextLiteral(inner.whenTrue, bindings)
    && isTextLiteral(inner.whenFalse, bindings)
  ) {
    return true
  }
  return false
}

function summarize(node: ts.Node, sf: ts.SourceFile): string {
  return node.getText(sf).replace(/\s+/g, " ").slice(0, 80)
}

export function findDomTranslationSafetyViolationsInSource(
  file: string,
  source: string,
  matchedAllowlistKeys?: Set<string>,
): DomTranslationSafetyViolation[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const paraglideBindings = collectParaglideBindings(sf)
  const violations: DomTranslationSafetyViolation[] = []

  function checkOpening(opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement): void {
    const keyAttr = getJsxAttr(opening, "key", sf)
    if (!keyAttr || isStaticKeyAttr(keyAttr)) return
    const tag = getTagName(opening, sf)
    if (!KEYED_PROVIDER_TAG_RE.test(tag)) return
    if (isInsideListCallback(opening)) return
    const allowKey = `${file}::${tag}`
    if (ALLOWED_KEYED_PROVIDERS.has(allowKey)) {
      matchedAllowlistKeys?.add(allowKey)
      return
    }
    violations.push({
      file,
      line: lineOf(sf, opening),
      rule: "no-keyed-provider",
      detail: `Dynamic key on <${tag} ${summarize(keyAttr, sf)}> remounts its subtree and can trigger removeChild crashes; swap state/owner in-place instead.`,
    })
  }

  function visit(node: ts.Node, inNonTranslatedSubtree: boolean): void {
    if (ts.isJsxSelfClosingElement(node)) {
      checkOpening(node)
      visit(node.attributes, inNonTranslatedSubtree)
      return
    }

    if (ts.isJsxElement(node)) {
      checkOpening(node.openingElement)
      const tag = getTagName(node.openingElement, sf)
      const skipSubtree =
        inNonTranslatedSubtree
        || NON_TRANSLATED_TAGS.has(tag.toLowerCase())
        || hasTranslateNo(node.openingElement, sf)
      visit(node.openingElement.attributes, skipSubtree)
      if (!skipSubtree) {
        checkChildren(node.children, tag)
      }
      for (const child of node.children) {
        visit(child, skipSubtree)
      }
      return
    }

    if (ts.isJsxFragment(node)) {
      if (!inNonTranslatedSubtree) {
        checkChildren(node.children, "<>")
      }
      for (const child of node.children) {
        visit(child, inNonTranslatedSubtree)
      }
      return
    }

    ts.forEachChild(node, (child) => visit(child, inNonTranslatedSubtree))
  }

  function checkChildren(children: ts.NodeArray<ts.JsxChild>, parentTag: string): void {
    const sig = children.filter((child) => {
      if (ts.isJsxText(child)) return child.getText(sf).trim().length > 0
      if (ts.isJsxExpression(child) && !child.expression) return false
      if (isWhitespaceOnlyStringExpr(child)) return false
      return true
    })

    for (let i = 0; i < sig.length; i += 1) {
      const child = sig[i]!
      if (!ts.isJsxExpression(child) || !child.expression) continue
      const inner = unwrap(child.expression)

      // T1a: {cond && "text"} or {cond ? "text" : null}
      if (isLogicalAnd(inner)) {
        const right = rightmostLogicalAnd(inner)
        if (isTextLiteral(right, paraglideBindings)) {
          violations.push({
            file,
            line: lineOf(sf, child),
            rule: "no-conditional-bare-text",
            detail: `Conditional bare text in <${parentTag}>: ${summarize(child, sf)}. Wrap in <span> so browser translation cannot trigger removeChild.`,
          })
        }
      } else if (ts.isConditionalExpression(inner)) {
        const whenTrue = unwrap(inner.whenTrue)
        const whenFalse = unwrap(inner.whenFalse)
        const tText = isTextLiteral(whenTrue, paraglideBindings)
        const fText = isTextLiteral(whenFalse, paraglideBindings)
        const tNull = isNullishLiteral(whenTrue)
        const fNull = isNullishLiteral(whenFalse)
        const tJsx = isJsxNode(whenTrue)
        const fJsx = isJsxNode(whenFalse)

        if ((tText && fNull) || (fText && tNull)) {
          violations.push({
            file,
            line: lineOf(sf, child),
            rule: "no-conditional-bare-text",
            detail: `Conditional bare text in <${parentTag}>: ${summarize(child, sf)}. Wrap in <span> so browser translation cannot trigger removeChild.`,
          })
        } else if ((tJsx && fText) || (fJsx && tText)) {
          // T1b: {cond ? <El /> : "text"}
          violations.push({
            file,
            line: lineOf(sf, child),
            rule: "no-mixed-element-text-ternary",
            detail: `Mixed element/bare-text ternary in <${parentTag}>: ${summarize(child, sf)}. Wrap the text branch in <span>.`,
          })
        } else if (
          sig.length > 1
          && tText
          && fText
          && (isEmptyStringLiteral(whenTrue) || isEmptyStringLiteral(whenFalse))
        ) {
          // T3b: split-word / empty-string suffix ternary alongside sibling text/elements
          violations.push({
            file,
            line: lineOf(sf, child),
            rule: "no-split-word-empty-ternary",
            detail: `Empty-branch bare text ternary with siblings in <${parentTag}>: ${summarize(child, sf)}. Combine into one string or wrap in <span>.`,
          })
        }
      }

      // T2: dynamic/swapping JSX element immediately before bare text (insertBefore anchor crash)
      if (isDynamicJsxElement(child)) {
        const next = sig[i + 1]
        if (next && isBareTextChild(next, paraglideBindings)) {
          violations.push({
            file,
            line: lineOf(sf, next),
            rule: "no-bare-text-after-dynamic-jsx",
            detail: `Bare text ${summarize(next, sf)} follows dynamic JSX ${summarize(child, sf)} in <${parentTag}>. Wrap the text in <span> so insertBefore anchors on a stable element.`,
          })
        }
      }

      // T3a: bare text immediately before conditional mount/unmount JSX element
      if (isConditionalMountJsx(child)) {
        const prev = sig[i - 1]
        if (prev && isBareTextChild(prev, paraglideBindings)) {
          violations.push({
            file,
            line: lineOf(sf, prev),
            rule: "no-bare-text-before-conditional-jsx",
            detail: `Bare text ${summarize(prev, sf)} precedes conditional JSX ${summarize(child, sf)} in <${parentTag}>. Wrap the text in <span>.`,
          })
        }
      }
    }
  }

  visit(sf, false)
  return violations
}

export function validateDomTranslationSafety(
  rootDir: string,
  files?: ReadonlyArray<{ file: string; source: string }>,
): DomTranslationSafetyReport {
  const targets = files ?? walkRepoFiles(rootDir, SCAN_ROOTS, isProductionTsxFile)
  const matchedAllowlistKeys = new Set<string>()
  const violations: DomTranslationSafetyViolation[] = []

  for (const { file, source } of targets) {
    violations.push(
      ...findDomTranslationSafetyViolationsInSource(file, source, matchedAllowlistKeys),
    )
  }

  const unusedAllowlistEntries = files
    ? []
    : [...ALLOWED_KEYED_PROVIDERS].filter((entry) => !matchedAllowlistKeys.has(entry))

  return {
    scannedFileCount: targets.length,
    violations,
    unusedAllowlistEntries,
  }
}
