import ts from "typescript"
import { compareCodePoint, walkRepoFiles } from "./ast-scan-helpers"

export type PrimitiveTouchAndTabsRule =
  | "no-primitive-after-inset-clobber"
  | "no-unlayered-important-tabs-crusher"
  | "no-raw-tablist-outside-primitive"
  | "no-bare-icon-button-size-11"

export interface PrimitiveTouchAndTabsViolation {
  file: string
  line: number
  rule: PrimitiveTouchAndTabsRule
  detail: string
}

export interface PrimitiveTouchAndTabsReport {
  scannedTsxCount: number
  scannedCssCount: number
  rawTablistFiles: string[]
  unusedRawTablistAllowlist: string[]
  violations: PrimitiveTouchAndTabsViolation[]
}

const GUARDED_TOUCH_PRIMITIVES = new Set([
  "Button",
  "IconButton",
  "TabsTrigger",
  "Switch",
  "Checkbox",
  "RadioGroupItem",
  "SelectTrigger",
])

const GUARDED_PRIMITIVE_FILES = new Set([
  "src/web/src/components/ui/button.tsx",
  "src/web/src/components/ui/icon-button.tsx",
  "src/web/src/components/ui/tabs.tsx",
  "src/web/src/components/ui/switch.tsx",
  "src/web/src/components/ui/checkbox.tsx",
  "src/web/src/components/ui/radio-group.tsx",
  "src/web/src/components/ui/select.tsx",
])

const RAW_TABLIST_ALLOWLIST = new Set([
  "src/web/src/components/community/schedule/schedule-week-view.tsx",
  "src/web/src/components/community/shell/desktop-tabs/desktop-chat-pane.tsx",
])

const AFTER_INSET_TOKEN_RE = /(?:^|:)after:-?inset(?:-[xy])?-(?!auto$)/
const DESKTOP_SIZE_11_GUARD_RE =
  /^(?:(?:sm|md|lg|xl|2xl):size-(?!11$)|sm:hidden$|md:hidden$|bg-transparent!$|!bg-transparent$)/
const NON_SIZE_11_SIZE_RE = /^(?:(?:sm|md|lg|xl|2xl):)?size-(?!11$)/
const TABS_SLOT_SELECTOR_RE = /\[data-slot="tabs-(?:list|trigger)"\]/
const TABS_CRUSHER_PROP_RE = /^(?:height|min-height|max-height|padding|padding-block|padding-top|padding-bottom)$/i
const EXEMPT_TABS_CSS_FILES = new Set([
  "src/web/src/components/brand/festive-lights.module.css",
])

function isProductionTsx(relPath: string): boolean {
  if (!relPath.endsWith(".tsx")) return false
  if (/\.(?:test|spec|stories)\.tsx$/.test(relPath)) return false
  if (relPath.includes("/test/") || relPath.includes("/__tests__/") || relPath.includes("/test-runtime/")) return false
  return true
}

function getJsxTagName(tagName: ts.JsxTagNameExpression): string {
  if (ts.isIdentifier(tagName)) return tagName.text
  if (ts.isPropertyAccessExpression(tagName)) return `${getJsxTagName(tagName.expression)}.${tagName.name.text}`
  return ""
}

function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) return prop
  }
  return undefined
}

function unwrapTs(node: ts.Node): ts.Node {
  let cur = node
  while (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression
  }
  return cur
}

function staticStringAttr(attr: ts.JsxAttribute | undefined): string | null {
  if (!attr?.initializer) return null
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapTs(attr.initializer.expression)
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  }
  return null
}

function collectClassTokens(node: ts.Node, out: string[] = []): string[] {
  const cur = unwrapTs(node)
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    for (const tok of cur.text.split(/\s+/)) if (tok) out.push(tok)
    return out
  }
  if (ts.isTemplateExpression(cur)) {
    for (const tok of cur.head.text.split(/\s+/)) if (tok) out.push(tok)
    for (const span of cur.templateSpans) {
      collectClassTokens(span.expression, out)
      for (const tok of span.literal.text.split(/\s+/)) if (tok) out.push(tok)
    }
    return out
  }
  if (ts.isJsxExpression(cur) && cur.expression) {
    return collectClassTokens(cur.expression, out)
  }
  if (ts.isConditionalExpression(cur)) {
    collectClassTokens(cur.whenTrue, out)
    collectClassTokens(cur.whenFalse, out)
    return out
  }
  if (ts.isBinaryExpression(cur)) {
    if (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      return collectClassTokens(cur.right, out)
    }
    collectClassTokens(cur.left, out)
    collectClassTokens(cur.right, out)
    return out
  }
  if (ts.isCallExpression(cur) && ts.isIdentifier(cur.expression) && (cur.expression.text === "cn" || cur.expression.text === "clsx" || cur.expression.text === "twMerge")) {
    for (const arg of cur.arguments) collectClassTokens(arg, out)
  }
  return out
}

function containsGuardedPrimitiveJsx(node: ts.Node): string | null {
  const cur = unwrapTs(node)
  if (ts.isJsxOpeningElement(cur) || ts.isJsxSelfClosingElement(cur)) {
    const tag = getJsxTagName(cur.tagName)
    if (GUARDED_TOUCH_PRIMITIVES.has(tag)) return tag
    const renderAttr = getJsxAttribute(cur.attributes, "render")
    if (renderAttr?.initializer && ts.isJsxExpression(renderAttr.initializer) && renderAttr.initializer.expression) {
      return containsGuardedPrimitiveJsx(renderAttr.initializer.expression)
    }
  }
  if (ts.isJsxElement(cur)) return containsGuardedPrimitiveJsx(cur.openingElement)
  if (ts.isBinaryExpression(cur)) {
    return containsGuardedPrimitiveJsx(cur.left) ?? containsGuardedPrimitiveJsx(cur.right)
  }
  if (ts.isConditionalExpression(cur)) {
    return containsGuardedPrimitiveJsx(cur.whenTrue) ?? containsGuardedPrimitiveJsx(cur.whenFalse)
  }
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
    if (!ts.isBlock(cur.body)) return containsGuardedPrimitiveJsx(cur.body)
    let found: string | null = null
    const scan = (inner: ts.Node) => {
      if (found) return
      if (ts.isReturnStatement(inner) && inner.expression) {
        found = containsGuardedPrimitiveJsx(inner.expression)
      }
      ts.forEachChild(inner, scan)
    }
    scan(cur.body)
    return found
  }
  return null
}

interface ClassAnalysis {
  unconditional: string[]
  conditionals: Array<
    | { kind: "and"; expr: ClassAnalysis }
    | { kind: "ternary"; whenTrue: ClassAnalysis; whenFalse: ClassAnalysis }
  >
}

function splitTokens(text: string): string[] {
  return text.split(/\s+/).filter(Boolean)
}

function mergeAnalysis(target: ClassAnalysis, src: ClassAnalysis): void {
  target.unconditional.push(...src.unconditional)
  target.conditionals.push(...src.conditionals)
}

function collectConstBindings(
  statements: ts.NodeArray<ts.Statement>,
  parent: ReadonlyMap<string, ts.Expression>,
): Map<string, ts.Expression> {
  const next = new Map(parent)
  for (const stmt of statements) {
    if (!ts.isVariableStatement(stmt)) continue
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        next.set(decl.name.text, decl.initializer)
      }
    }
  }
  return next
}

function analyzeClassExpr(
  node: ts.Node,
  constScope: ReadonlyMap<string, ts.Expression>,
  visited: ReadonlySet<string> = new Set(),
): ClassAnalysis {
  const out: ClassAnalysis = { unconditional: [], conditionals: [] }
  const cur = unwrapTs(node)
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    out.unconditional.push(...splitTokens(cur.text))
    return out
  }
  if (ts.isTemplateExpression(cur)) {
    out.unconditional.push(...splitTokens(cur.head.text))
    for (const span of cur.templateSpans) {
      mergeAnalysis(out, analyzeClassExpr(span.expression, constScope, visited))
      out.unconditional.push(...splitTokens(span.literal.text))
    }
    return out
  }
  if (ts.isJsxExpression(cur) && cur.expression) {
    return analyzeClassExpr(cur.expression, constScope, visited)
  }
  if (ts.isIdentifier(cur)) {
    const bound = constScope.get(cur.text)
    if (bound && !visited.has(cur.text)) {
      const nextVisited = new Set(visited)
      nextVisited.add(cur.text)
      return analyzeClassExpr(bound, constScope, nextVisited)
    }
    return out
  }
  if (ts.isConditionalExpression(cur)) {
    out.conditionals.push({
      kind: "ternary",
      whenTrue: analyzeClassExpr(cur.whenTrue, constScope, visited),
      whenFalse: analyzeClassExpr(cur.whenFalse, constScope, visited),
    })
    return out
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      out.conditionals.push({
        kind: "and",
        expr: analyzeClassExpr(cur.right, constScope, visited),
      })
      return out
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      out.conditionals.push({
        kind: "ternary",
        whenTrue: analyzeClassExpr(cur.left, constScope, visited),
        whenFalse: analyzeClassExpr(cur.right, constScope, visited),
      })
      return out
    }
    if (op === ts.SyntaxKind.PlusToken) {
      mergeAnalysis(out, analyzeClassExpr(cur.left, constScope, visited))
      mergeAnalysis(out, analyzeClassExpr(cur.right, constScope, visited))
    }
    return out
  }
  if (
    ts.isCallExpression(cur)
    && ts.isIdentifier(cur.expression)
    && (cur.expression.text === "cn" || cur.expression.text === "clsx" || cur.expression.text === "twMerge")
  ) {
    for (const arg of cur.arguments) {
      mergeAnalysis(out, analyzeClassExpr(arg, constScope, visited))
    }
    return out
  }
  if (ts.isObjectLiteralExpression(cur)) {
    for (const prop of cur.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      const keyText =
        ts.isStringLiteral(prop.name) || ts.isNoSubstitutionTemplateLiteral(prop.name) || ts.isIdentifier(prop.name)
          ? prop.name.text
          : null
      if (keyText) {
        out.conditionals.push({
          kind: "and",
          expr: { unconditional: splitTokens(keyText), conditionals: [] },
        })
      }
    }
    return out
  }
  return out
}

function hasAnyNonSize11Token(analysis: ClassAnalysis): boolean {
  if (analysis.unconditional.some((tok) => NON_SIZE_11_SIZE_RE.test(tok))) return true
  return analysis.conditionals.some((cond) =>
    cond.kind === "and"
      ? hasAnyNonSize11Token(cond.expr)
      : hasAnyNonSize11Token(cond.whenTrue) || hasAnyNonSize11Token(cond.whenFalse),
  )
}

function hasUnguardedBareSize11(analysis: ClassAnalysis, inheritedUnconditional: readonly string[]): boolean {
  const effectiveUnconditional = [...inheritedUnconditional, ...analysis.unconditional]
  const hasDesktopGuard = effectiveUnconditional.some((tok) => DESKTOP_SIZE_11_GUARD_RE.test(tok))

  if (analysis.unconditional.includes("size-11") && !hasDesktopGuard) {
    return true
  }

  for (const cond of analysis.conditionals) {
    if (cond.kind === "and") {
      if (hasUnguardedBareSize11(cond.expr, effectiveUnconditional)) return true
    } else {
      const trueGuardedBySibling = hasAnyNonSize11Token(cond.whenFalse)
      const falseGuardedBySibling = hasAnyNonSize11Token(cond.whenTrue)
      if (!trueGuardedBySibling && hasUnguardedBareSize11(cond.whenTrue, effectiveUnconditional)) return true
      if (!falseGuardedBySibling && hasUnguardedBareSize11(cond.whenFalse, effectiveUnconditional)) return true
    }
  }

  return false
}

export function findTsxViolationsInSource(
  relPath: string,
  sourceText: string,
): { violations: PrimitiveTouchAndTabsViolation[]; hasRawTablist: boolean } {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: PrimitiveTouchAndTabsViolation[] = []
  let hasRawTablist = false
  const isPrimitiveImpl = GUARDED_PRIMITIVE_FILES.has(relPath)

  const visit = (node: ts.Node, scope: ReadonlyMap<string, ts.Expression>): void => {
    const activeScope =
      ts.isBlock(node) || ts.isModuleBlock(node)
        ? collectConstBindings(node.statements, scope)
        : scope

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(node.tagName)
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1

      // Rule 1: No after:-inset-* / after:inset-* overrides on guarded touch primitives (direct or via render={...})
      if (!isPrimitiveImpl) {
        let guardedTarget: string | null = GUARDED_TOUCH_PRIMITIVES.has(tag) ? tag : null
        if (!guardedTarget) {
          const renderAttr = getJsxAttribute(node.attributes, "render")
          if (renderAttr?.initializer && ts.isJsxExpression(renderAttr.initializer) && renderAttr.initializer.expression) {
            guardedTarget = containsGuardedPrimitiveJsx(renderAttr.initializer.expression)
          }
        }
        if (guardedTarget) {
          const classAttr = getJsxAttribute(node.attributes, "className")
          if (classAttr?.initializer) {
            const offending = collectClassTokens(classAttr.initializer).filter((tok) => AFTER_INSET_TOKEN_RE.test(tok))
            if (offending.length > 0) {
              violations.push({
                file: relPath,
                line,
                rule: "no-primitive-after-inset-clobber",
                detail: `<${tag}> (${guardedTarget}) clobbers built-in 44px ::after touch apron with "${offending.join(" ")}"`,
              })
            }

            // Rule 4: No bare size-11 on IconButton without an unconditional desktop size/visibility/transparent guard
            if (guardedTarget === "IconButton") {
              const analysis = analyzeClassExpr(classAttr.initializer, activeScope)
              if (hasUnguardedBareSize11(analysis, [])) {
                violations.push({
                  file: relPath,
                  line,
                  rule: "no-bare-icon-button-size-11",
                  detail:
                    `<${tag}> uses bare "size-11" without an unconditional desktop guard `
                    + '(e.g. "sm:size-7", "sm:hidden", "md:hidden", or "bg-transparent!")',
                })
              }
            }
          }
        }
      }

      // Rule 3: No raw role="tab" or role="tablist" outside tabs.tsx (beyond strict allowlist)
      if (relPath !== "src/web/src/components/ui/tabs.tsx") {
        const role = staticStringAttr(getJsxAttribute(node.attributes, "role"))
        if (role === "tab" || role === "tablist") {
          hasRawTablist = true
          if (!RAW_TABLIST_ALLOWLIST.has(relPath)) {
            violations.push({
              file: relPath,
              line,
              rule: "no-raw-tablist-outside-primitive",
              detail: `<${tag} role="${role}"> must use <Tabs>/<TabsList>/<TabsTrigger> from "@/components/ui/tabs"`,
            })
          }
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, activeScope))
  }

  const rootScope = collectConstBindings(sf.statements, new Map())
  visit(sf, rootScope)
  return { violations, hasRawTablist }
}

function stripCommentsPreservingLines(css: string): string {
  let out = ""
  let i = 0
  while (i < css.length) {
    const ch = css[i]!
    if (ch === '"' || ch === "'") {
      const quote = ch
      out += ch
      i += 1
      while (i < css.length) {
        const c = css[i]!
        out += c
        if (c === "\\" && i + 1 < css.length) {
          out += css[i + 1]!
          i += 2
          continue
        }
        i += 1
        if (c === quote) break
      }
      continue
    }
    if (ch === "/" && css[i + 1] === "*") {
      i += 2
      while (i < css.length && !(css[i] === "*" && css[i + 1] === "/")) {
        out += css[i] === "\n" ? "\n" : " "
        i += 1
      }
      i += 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function isExemptTabsSelector(selector: string): boolean {
  return selector.includes(":only-of-type") || selector.includes('[data-orientation="vertical"]')
}

export function findCssTabsCrusherViolationsInSource(
  relPath: string,
  cssText: string,
): PrimitiveTouchAndTabsViolation[] {
  if (EXEMPT_TABS_CSS_FILES.has(relPath)) return []
  const cleaned = stripCommentsPreservingLines(cssText)
  const violations: PrimitiveTouchAndTabsViolation[] = []

  const lineAt = (offset: number): number => {
    let line = 1
    for (let idx = 0; idx < offset && idx < cleaned.length; idx += 1) {
      if (cleaned[idx] === "\n") line += 1
    }
    return line
  }

  const walk = (start: number, end: number, insideLayer: boolean, parentSelectors: string[]) => {
    let i = start
    while (i < end) {
      while (i < end && /\s/.test(cleaned[i]!)) i += 1
      if (i >= end) break
      const headerStart = i
      let parenDepth = 0
      let quote: string | null = null
      while (i < end) {
        const ch = cleaned[i]!
        if (quote) {
          if (ch === "\\" && i + 1 < end) i += 2
          else {
            if (ch === quote) quote = null
            i += 1
          }
          continue
        }
        if (ch === '"' || ch === "'") {
          quote = ch
          i += 1
          continue
        }
        if (ch === "(") parenDepth += 1
        else if (ch === ")" && parenDepth > 0) parenDepth -= 1
        else if ((ch === "{" || ch === ";") && parenDepth === 0) break
        i += 1
      }
      if (i >= end) break
      const header = cleaned.slice(headerStart, i).trim()
      if (cleaned[i] === ";") {
        // Declaration inside parent selector block
        if (!insideLayer && parentSelectors.length > 0) {
          const colon = header.indexOf(":")
          if (colon > 0) {
            const prop = header.slice(0, colon).trim()
            const val = header.slice(colon + 1).trim()
            if (TABS_CRUSHER_PROP_RE.test(prop) && /!important\s*$/i.test(val)) {
              const badSelectors = parentSelectors.filter(
                (sel) => TABS_SLOT_SELECTOR_RE.test(sel) && !isExemptTabsSelector(sel),
              )
              if (badSelectors.length > 0) {
                violations.push({
                  file: relPath,
                  line: lineAt(headerStart),
                  rule: "no-unlayered-important-tabs-crusher",
                  detail: `Unlayered "${prop}: ${val}" on "${badSelectors[0]!.replace(/\s+/g, " ")}" can crush horizontal Tabs height/padding`,
                })
              }
            }
          }
        }
        i += 1
        continue
      }

      // Find matching '}'
      const bodyStart = i + 1
      let braceDepth = 1
      i += 1
      quote = null
      while (i < end && braceDepth > 0) {
        const ch = cleaned[i]!
        if (quote) {
          if (ch === "\\" && i + 1 < end) i += 2
          else {
            if (ch === quote) quote = null
            i += 1
          }
          continue
        }
        if (ch === '"' || ch === "'") {
          quote = ch
          i += 1
          continue
        }
        if (ch === "{") braceDepth += 1
        else if (ch === "}") braceDepth -= 1
        i += 1
      }
      const bodyEnd = i - 1

      if (header.startsWith("@")) {
        const isLayer = /^@layer\b/i.test(header)
        if (!/^@(?:keyframes|font-face|property)\b/i.test(header)) {
          walk(bodyStart, bodyEnd, insideLayer || isLayer, parentSelectors)
        }
      } else {
        const selectors = header.split(",").map((s) => s.trim()).filter(Boolean)
        const effective = parentSelectors.length === 0
          ? selectors
          : parentSelectors.flatMap((ps) => selectors.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`)))
        walk(bodyStart, bodyEnd, insideLayer, effective)
      }
    }
  }

  walk(0, cleaned.length, false, [])
  return violations
}

export function validatePrimitiveTouchAndTabs(repoRoot: string): PrimitiveTouchAndTabsReport {
  const tsxFiles = walkRepoFiles(repoRoot, ["src/web/src"], (rel) => isProductionTsx(rel))
  const cssFiles = walkRepoFiles(repoRoot, ["src/web/src"], (rel) => rel.endsWith(".css"))

  const violations: PrimitiveTouchAndTabsViolation[] = []
  const rawTablistFiles: string[] = []

  for (const { file, source } of tsxFiles) {
    const res = findTsxViolationsInSource(file, source)
    violations.push(...res.violations)
    if (res.hasRawTablist) rawTablistFiles.push(file)
  }

  for (const { file, source } of cssFiles) {
    violations.push(...findCssTabsCrusherViolationsInSource(file, source))
  }

  const rawSet = new Set(rawTablistFiles)
  const unusedRawTablistAllowlist = [...RAW_TABLIST_ALLOWLIST].filter((entry) => !rawSet.has(entry)).sort(compareCodePoint)

  return {
    scannedTsxCount: tsxFiles.length,
    scannedCssCount: cssFiles.length,
    rawTablistFiles,
    unusedRawTablistAllowlist,
    violations,
  }
}
