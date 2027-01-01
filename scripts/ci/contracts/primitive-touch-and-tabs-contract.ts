import ts from "typescript"
import {
  buildExportedStringConstImports,
  compareCodePoint,
  lineOf,
  propName,
  strLit,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export type PrimitiveTouchAndTabsRule =
  | "no-primitive-after-inset-clobber"
  | "no-unlayered-important-tabs-crusher"
  | "no-raw-tablist-outside-primitive"
  | "no-bare-icon-button-size-11"
  | "no-bloated-primitive-height-11"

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
const BLOATED_11_TOKEN_RE = /(?:^|:)!?(?:min-)?(?:h|size)-(?:11|\[44px\]|\[2\.75rem\])!?$/
const SIZE_11_ANY_RE = /(?:^|:)!?size-(?:11|\[44px\]|\[2\.75rem\])!?$/
const BARE_H_11_RE = /^!?h-(?:11|\[44px\]|\[2\.75rem\])!?$/
const BARE_MIN_H_11_RE = /^!?min-h-(?:11|\[44px\]|\[2\.75rem\])!?$/
const DESKTOP_HEIGHT_SHRINK_RE =
  /^(?:(?:sm|md|lg|xl|2xl|@sm|@md|@lg|@xl):)(?:data-\[size=[^\]]+\]:)?(?:min-)?h-(?!11$|\[44px\]$|\[2\.75rem\]$)/
const BUTTON_LIKE_TAGS = new Set(["Button", "AlertDialogAction", "AlertDialogCancel"])
const TABS_SLOT_SELECTOR_RE = /\[data-slot="tabs-(?:list|trigger)"\]/
const TABS_CRUSHER_PROP_RE = /^(?:height|min-height|max-height|padding|padding-block|padding-top|padding-bottom)$/i
const EXEMPT_TABS_CSS_FILES = new Set([
  "src/web/src/components/brand/festive-lights.module.css",
])

function isProductionTsOrTsx(relPath: string): boolean {
  return (relPath.endsWith(".ts") || relPath.endsWith(".tsx"))
    && !/\.(?:test|spec|stories)\.tsx?$/.test(relPath)
    && !relPath.includes("/test/")
    && !relPath.includes("/__tests__/")
    && !relPath.includes("/test-runtime/")
}

function isProductionTsx(relPath: string): boolean {
  return relPath.endsWith(".tsx") && isProductionTsOrTsx(relPath)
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
  return ts.isExpression(node) ? unwrap(node) : node
}

function staticStringAttr(attr: ts.JsxAttribute | undefined): string | null {
  if (!attr?.initializer) return null
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    return strLit(attr.initializer.expression)
  }
  return null
}

function resolveRenderTargetJsx(
  node: ts.Node,
  paramDefaults: ReadonlyMap<string, ts.Expression>,
  constScope: ReadonlyMap<string, ScopeBinding>,
  predicate: (tag: string) => boolean,
  visited: ReadonlySet<string> = new Set(),
): { tag: string; attrs: ts.JsxAttributes } | null {
  const cur = unwrapTs(node)
  if (ts.isIdentifier(cur)) {
    if (visited.has(cur.text)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(cur.text)
    const paramInit = paramDefaults.get(cur.text)
    if (paramInit) return resolveRenderTargetJsx(paramInit, paramDefaults, constScope, predicate, nextVisited)
    const constBind = constScope.get(cur.text)
    if (constBind?.kind === "expr") {
      return resolveRenderTargetJsx(constBind.node, paramDefaults, constScope, predicate, nextVisited)
    }
    return null
  }
  if (ts.isJsxOpeningElement(cur) || ts.isJsxSelfClosingElement(cur)) {
    const tag = getJsxTagName(cur.tagName)
    if (predicate(tag)) return { tag, attrs: cur.attributes }
    const nested = getJsxAttribute(cur.attributes, "render")
    if (nested?.initializer && ts.isJsxExpression(nested.initializer) && nested.initializer.expression) {
      return resolveRenderTargetJsx(nested.initializer.expression, paramDefaults, constScope, predicate, visited)
    }
    return null
  }
  if (ts.isJsxElement(cur)) {
    return resolveRenderTargetJsx(cur.openingElement, paramDefaults, constScope, predicate, visited)
  }
  if (ts.isBinaryExpression(cur)) {
    return (
      resolveRenderTargetJsx(cur.left, paramDefaults, constScope, predicate, visited)
      ?? resolveRenderTargetJsx(cur.right, paramDefaults, constScope, predicate, visited)
    )
  }
  if (ts.isConditionalExpression(cur)) {
    return (
      resolveRenderTargetJsx(cur.whenTrue, paramDefaults, constScope, predicate, visited)
      ?? resolveRenderTargetJsx(cur.whenFalse, paramDefaults, constScope, predicate, visited)
    )
  }
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
    if (!ts.isBlock(cur.body)) {
      return resolveRenderTargetJsx(cur.body, paramDefaults, constScope, predicate, visited)
    }
    let found: { tag: string; attrs: ts.JsxAttributes } | null = null
    const scan = (inner: ts.Node) => {
      if (found) return
      if (ts.isReturnStatement(inner) && inner.expression) {
        found = resolveRenderTargetJsx(inner.expression, paramDefaults, constScope, predicate, visited)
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

type ScopeBinding = { kind: "expr"; node: ts.Expression } | { kind: "str"; value: string }

interface ButtonRuleMeta {
  explicitSizeLg: boolean
  isGhostOrLink: boolean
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
  parent: ReadonlyMap<string, ScopeBinding>,
): Map<string, ScopeBinding> {
  const next = new Map(parent)
  for (const stmt of statements) {
    if (!ts.isVariableStatement(stmt)) continue
    if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        next.set(decl.name.text, { kind: "expr", node: decl.initializer })
      }
    }
  }
  return next
}

function collectParamDefaults(
  node: ts.Node,
  parent: ReadonlyMap<string, ts.Expression>,
): Map<string, ts.Expression> {
  if (!ts.isFunctionLike(node)) return new Map(parent)
  const next = new Map(parent)
  const add = (name: ts.BindingName, init?: ts.Expression): void => {
    if (ts.isIdentifier(name) && init) next.set(name.text, init)
    else if (ts.isObjectBindingPattern(name)) for (const el of name.elements) add(el.name, el.initializer)
    else if (ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) if (ts.isBindingElement(el)) add(el.name, el.initializer)
    }
  }
  for (const param of node.parameters) add(param.name, param.initializer)
  return next
}

function extractArrayForJoin(expr: ts.Expression): ts.ArrayLiteralExpression | null {
  const cur = unwrapTs(expr)
  if (ts.isArrayLiteralExpression(cur)) return cur
  if (
    ts.isCallExpression(cur)
    && ts.isPropertyAccessExpression(cur.expression)
    && cur.expression.name.text === "filter"
  ) {
    return extractArrayForJoin(cur.expression.expression)
  }
  return null
}

function getPropertyKeyName(name: ts.PropertyName): string | null {
  return propName(name) ?? (ts.isNoSubstitutionTemplateLiteral(name) ? name.text : null)
}

function analyzeClassExpr(
  node: ts.Node,
  constScope: ReadonlyMap<string, ScopeBinding>,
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
      if (bound.kind === "str") {
        out.unconditional.push(...splitTokens(bound.value))
        return out
      }
      const nextVisited = new Set(visited)
      nextVisited.add(cur.text)
      return analyzeClassExpr(bound.node, constScope, nextVisited)
    }
    return out
  }
  if (ts.isPropertyAccessExpression(cur)) {
    const obj = unwrapTs(cur.expression)
    if (ts.isIdentifier(obj)) {
      const bound = constScope.get(obj.text)
      if (bound?.kind === "expr" && !visited.has(obj.text)) {
        const nextVisited = new Set(visited)
        nextVisited.add(obj.text)
        const unwrappedObj = unwrapTs(bound.node)
        if (ts.isObjectLiteralExpression(unwrappedObj)) {
          for (const prop of unwrappedObj.properties) {
            if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === cur.name.text) {
              return analyzeClassExpr(prop.initializer, constScope, nextVisited)
            }
          }
        }
      }
    }
    return out
  }
  if (ts.isElementAccessExpression(cur)) {
    const obj = unwrapTs(cur.expression)
    const targetObj = ts.isIdentifier(obj)
      ? (() => {
          const bound = constScope.get(obj.text)
          return bound?.kind === "expr" && !visited.has(obj.text) ? unwrapTs(bound.node) : null
        })()
      : obj
    if (targetObj && ts.isObjectLiteralExpression(targetObj)) {
      const nextVisited = ts.isIdentifier(obj) ? new Set([...visited, obj.text]) : visited
      for (const prop of targetObj.properties) {
        if (ts.isPropertyAssignment(prop)) {
          out.conditionals.push({
            kind: "and",
            expr: analyzeClassExpr(prop.initializer, constScope, nextVisited),
          })
        }
      }
    }
    return out
  }
  if (ts.isArrayLiteralExpression(cur)) {
    for (const el of cur.elements) {
      mergeAnalysis(out, analyzeClassExpr(el, constScope, visited))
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
  if (ts.isCallExpression(cur)) {
    if (
      ts.isIdentifier(cur.expression)
      && (cur.expression.text === "cn" || cur.expression.text === "clsx" || cur.expression.text === "twMerge")
    ) {
      for (const arg of cur.arguments) {
        mergeAnalysis(out, analyzeClassExpr(arg, constScope, visited))
      }
      return out
    }
    if (ts.isIdentifier(cur.expression) && cur.expression.text === "buttonVariants") {
      const first = cur.arguments[0] ? unwrapTs(cur.arguments[0]) : null
      if (first && ts.isObjectLiteralExpression(first)) {
        for (const prop of first.properties) {
          if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === "className") {
            mergeAnalysis(out, analyzeClassExpr(prop.initializer, constScope, visited))
          }
        }
      }
      return out
    }
    if (ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === "join") {
      const arr = extractArrayForJoin(cur.expression.expression)
      if (arr) {
        for (const el of arr.elements) {
          mergeAnalysis(out, analyzeClassExpr(el, constScope, visited))
        }
      }
      return out
    }
  }
  if (ts.isObjectLiteralExpression(cur)) {
    for (const prop of cur.properties) {
      if (!ts.isPropertyAssignment(prop)) continue
      const keyText = getPropertyKeyName(prop.name)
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

function collectAllAnalysisTokens(analysis: ClassAnalysis, out: string[] = []): string[] {
  out.push(...analysis.unconditional)
  for (const cond of analysis.conditionals) {
    if (cond.kind === "and") {
      collectAllAnalysisTokens(cond.expr, out)
    } else {
      collectAllAnalysisTokens(cond.whenTrue, out)
      collectAllAnalysisTokens(cond.whenFalse, out)
    }
  }
  return out
}

function resolveStaticAttrValues(
  node: ts.Node | undefined,
  constScope: ReadonlyMap<string, ScopeBinding>,
  visited: ReadonlySet<string> = new Set(),
): string[] {
  if (!node) return []
  const cur = unwrapTs(node)
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) return [cur.text]
  if (ts.isJsxExpression(cur) && cur.expression) return resolveStaticAttrValues(cur.expression, constScope, visited)
  if (ts.isIdentifier(cur)) {
    const bound = constScope.get(cur.text)
    if (!bound || visited.has(cur.text)) return []
    if (bound.kind === "str") return [bound.value]
    const next = new Set(visited)
    next.add(cur.text)
    return resolveStaticAttrValues(bound.node, constScope, next)
  }
  if (ts.isConditionalExpression(cur)) {
    return [
      ...resolveStaticAttrValues(cur.whenTrue, constScope, visited),
      ...resolveStaticAttrValues(cur.whenFalse, constScope, visited),
    ]
  }
  return []
}

function getButtonMetaFromJsx(
  attrs: ts.JsxAttributes,
  constScope: ReadonlyMap<string, ScopeBinding>,
): ButtonRuleMeta {
  const sizeAttr = getJsxAttribute(attrs, "size")
  const variantAttr = getJsxAttribute(attrs, "variant")
  const sizeValues = sizeAttr?.initializer ? resolveStaticAttrValues(sizeAttr.initializer, constScope) : []
  const variantValues = variantAttr?.initializer ? resolveStaticAttrValues(variantAttr.initializer, constScope) : []
  return {
    explicitSizeLg: sizeValues.length > 0 && sizeValues.every((v) => v === "lg"),
    isGhostOrLink: variantValues.some((v) => v === "ghost" || v === "link"),
  }
}

function getButtonMetaFromVariantsCall(
  call: ts.CallExpression,
  constScope: ReadonlyMap<string, ScopeBinding>,
): ButtonRuleMeta {
  const first = call.arguments[0] ? unwrapTs(call.arguments[0]) : null
  if (!first || !ts.isObjectLiteralExpression(first)) {
    return { explicitSizeLg: false, isGhostOrLink: false }
  }
  let sizeValues: string[] = []
  let variantValues: string[] = []
  for (const prop of first.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const key = getPropertyKeyName(prop.name)
    if (key === "size") sizeValues = resolveStaticAttrValues(prop.initializer, constScope)
    if (key === "variant") variantValues = resolveStaticAttrValues(prop.initializer, constScope)
  }
  return {
    explicitSizeLg: sizeValues.length > 0 && sizeValues.every((v) => v === "lg"),
    isGhostOrLink: variantValues.some((v) => v === "ghost" || v === "link"),
  }
}

function detectLocalSelectTriggerWrappers(sf: ts.SourceFile): Set<string> {
  const wrappers = new Set<string>()
  const inspectBody = (name: string, body: ts.Node): void => {
    let wrapsSelect = false
    const walk = (n: ts.Node): void => {
      if (wrapsSelect) return
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        if (getJsxTagName(n.tagName) === "SelectTrigger") {
          const cls = getJsxAttribute(n.attributes, "className")
          if (cls?.initializer && ts.isJsxExpression(cls.initializer) && cls.initializer.expression) {
            const text = cls.initializer.expression.getText(sf)
            if (/\bclassName\b/.test(text)) wrapsSelect = true
          }
        }
      }
      ts.forEachChild(n, walk)
    }
    walk(body)
    if (wrapsSelect) wrappers.add(name)
  }

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      inspectBody(stmt.name.text, stmt.body)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const init = unwrapTs(decl.initializer)
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            inspectBody(decl.name.text, init.body)
          }
        }
      }
    }
  }
  return wrappers
}

function findBloatedHeight11Tokens(
  analysis: ClassAnalysis,
  inherited: readonly string[],
  insideAnd: boolean,
  ctx: { targetKind: "Button" | "SelectTrigger"; meta: ButtonRuleMeta; hasAnyDesktopShrink: boolean },
): string[] {
  const effective = [...inherited, ...analysis.unconditional]
  const bad: string[] = []
  for (const tok of analysis.unconditional) {
    if (!BLOATED_11_TOKEN_RE.test(tok)) continue
    if (ctx.targetKind === "SelectTrigger" || SIZE_11_ANY_RE.test(tok)) {
      bad.push(tok)
    } else if (BARE_MIN_H_11_RE.test(tok)) {
      const validB1 =
        !insideAnd && !ctx.hasAnyDesktopShrink && effective.includes("h-auto") && effective.includes("w-full")
      if (!validB1) bad.push(tok)
    } else if (BARE_H_11_RE.test(tok)) {
      const validB2 = !insideAnd && !ctx.hasAnyDesktopShrink && ctx.meta.explicitSizeLg && !ctx.meta.isGhostOrLink
      if (!validB2) bad.push(tok)
    } else {
      bad.push(tok)
    }
  }
  for (const cond of analysis.conditionals) {
    if (cond.kind === "and") {
      bad.push(...findBloatedHeight11Tokens(cond.expr, effective, true, ctx))
    } else {
      bad.push(...findBloatedHeight11Tokens(cond.whenTrue, effective, insideAnd, ctx))
      bad.push(...findBloatedHeight11Tokens(cond.whenFalse, effective, insideAnd, ctx))
    }
  }
  return bad
}

function evaluateBloatedHeight11(
  analysis: ClassAnalysis,
  targetKind: "Button" | "SelectTrigger",
  meta: ButtonRuleMeta,
): string[] {
  const allTokens = collectAllAnalysisTokens(analysis)
  if (!allTokens.some((tok) => BLOATED_11_TOKEN_RE.test(tok))) return []
  const hasAnyDesktopShrink = allTokens.some((tok) => DESKTOP_HEIGHT_SHRINK_RE.test(tok))
  const found = findBloatedHeight11Tokens(analysis, [], false, { targetKind, meta, hasAnyDesktopShrink })
  return [...new Set(found)]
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
  externalConsts?: ReadonlyMap<string, string>,
): { violations: PrimitiveTouchAndTabsViolation[]; hasRawTablist: boolean } {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: PrimitiveTouchAndTabsViolation[] = []
  let hasRawTablist = false
  const isPrimitiveImpl = GUARDED_PRIMITIVE_FILES.has(relPath)
  const localSelectWrappers = detectLocalSelectTriggerWrappers(sf)
  const reportedVariantCalls = new Set<ts.Node>()

  const checkBloated = (
    line: number,
    label: string,
    targetKind: "Button" | "SelectTrigger",
    expr: ts.Node,
    scope: ReadonlyMap<string, ScopeBinding>,
    meta: ButtonRuleMeta,
  ): void => {
    const analysis = analyzeClassExpr(expr, scope)
    const bad = evaluateBloatedHeight11(analysis, targetKind, meta)
    if (bad.length > 0) {
      violations.push({
        file: relPath,
        line,
        rule: "no-bloated-primitive-height-11",
        detail:
          `${label} visually bloats <${targetKind}> with "${bad.join(" ")}" `
          + "(primitives already provide invisible 44px ::after touch targets)",
      })
    }
  }

  const visit = (
    node: ts.Node,
    scope: ReadonlyMap<string, ScopeBinding>,
    paramDefaults: ReadonlyMap<string, ts.Expression>,
  ): void => {
    const activeScope =
      ts.isBlock(node) || ts.isModuleBlock(node)
        ? collectConstBindings(node.statements, scope)
        : scope
    const activeDefaults = ts.isFunctionLike(node) ? collectParamDefaults(node, paramDefaults) : paramDefaults

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = getJsxTagName(node.tagName)
      const line = lineOf(sf, node)

      // Rule 1 & Rule 4: after:-inset-* clobbers and bare IconButton size-11
      if (!isPrimitiveImpl) {
        let guardedTarget: string | null = GUARDED_TOUCH_PRIMITIVES.has(tag) ? tag : null
        if (!guardedTarget) {
          const renderAttr = getJsxAttribute(node.attributes, "render")
          if (renderAttr?.initializer && ts.isJsxExpression(renderAttr.initializer) && renderAttr.initializer.expression) {
            guardedTarget =
              resolveRenderTargetJsx(
                renderAttr.initializer.expression,
                activeDefaults,
                activeScope,
                (t) => GUARDED_TOUCH_PRIMITIVES.has(t),
              )?.tag ?? null
          }
        }
        const classAttr = getJsxAttribute(node.attributes, "className")
        if (guardedTarget && classAttr?.initializer) {
          const analysis = analyzeClassExpr(classAttr.initializer, activeScope)
          const offending = collectAllAnalysisTokens(analysis).filter((tok) => AFTER_INSET_TOKEN_RE.test(tok))
          if (offending.length > 0) {
            violations.push({
              file: relPath,
              line,
              rule: "no-primitive-after-inset-clobber",
              detail: `<${tag}> (${guardedTarget}) clobbers built-in 44px ::after touch apron with "${offending.join(" ")}"`,
            })
          }

          // Rule 4: No bare size-11 on IconButton without an unconditional desktop size/visibility/transparent guard
          if (guardedTarget === "IconButton" && hasUnguardedBareSize11(analysis, [])) {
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

        // Rule 5: Ban visual h-11 / min-h-11 / size-11 bloat on Button, SelectTrigger, AlertDialogAction/Cancel, ConfirmDialog, and wrappers
        if (classAttr?.initializer) {
          if (tag === "SelectTrigger" || localSelectWrappers.has(tag)) {
            checkBloated(line, `<${tag}>`, "SelectTrigger", classAttr.initializer, activeScope, {
              explicitSizeLg: false,
              isGhostOrLink: false,
            })
          } else if (BUTTON_LIKE_TAGS.has(tag)) {
            checkBloated(
              line,
              `<${tag}>`,
              "Button",
              classAttr.initializer,
              activeScope,
              getButtonMetaFromJsx(node.attributes, activeScope),
            )
          } else {
            const renderInit = getJsxAttribute(node.attributes, "render")?.initializer
            if (renderInit && ts.isJsxExpression(renderInit) && renderInit.expression) {
              const target = resolveRenderTargetJsx(
                renderInit.expression,
                activeDefaults,
                activeScope,
                (t) => t === "SelectTrigger" || BUTTON_LIKE_TAGS.has(t),
              )
              if (target) {
                const targetKind = target.tag === "SelectTrigger" ? "SelectTrigger" : "Button"
                const meta =
                  targetKind === "Button"
                    ? getButtonMetaFromJsx(target.attrs, activeScope)
                    : { explicitSizeLg: false, isGhostOrLink: false }
                checkBloated(line, `<${tag} render={...}>`, targetKind, classAttr.initializer, activeScope, meta)
              }
            }
          }
        }
        if (tag === "ConfirmDialog") {
          const actionCls = getJsxAttribute(node.attributes, "actionClassName")
          if (actionCls?.initializer) {
            checkBloated(line, "<ConfirmDialog actionClassName>", "Button", actionCls.initializer, activeScope, {
              explicitSizeLg: false,
              isGhostOrLink: false,
            })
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

    // Rule 5 on buttonVariants(...) and cn(buttonVariants(...), ...)
    if (!isPrimitiveImpl && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fnName = node.expression.text
      if (fnName === "cn" || fnName === "clsx" || fnName === "twMerge") {
        let bvCall: ts.CallExpression | null = null
        for (const arg of node.arguments) {
          const u = unwrapTs(arg)
          if (ts.isCallExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "buttonVariants") {
            bvCall = u
            break
          }
        }
        if (bvCall) {
          reportedVariantCalls.add(bvCall)
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          checkBloated(
            line,
            `${fnName}(buttonVariants(...))`,
            "Button",
            node,
            activeScope,
            getButtonMetaFromVariantsCall(bvCall, activeScope),
          )
        }
      } else if (fnName === "buttonVariants" && !reportedVariantCalls.has(node)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        checkBloated(
          line,
          "buttonVariants(...)",
          "Button",
          node,
          activeScope,
          getButtonMetaFromVariantsCall(node, activeScope),
        )
      }
    }

    ts.forEachChild(node, (child) => visit(child, activeScope, activeDefaults))
  }

  const seeded = new Map<string, ScopeBinding>()
  if (externalConsts) {
    for (const [name, value] of externalConsts) seeded.set(name, { kind: "str", value })
  }
  const rootScope = collectConstBindings(sf.statements, seeded)
  visit(sf, rootScope, new Map())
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
  const allCodeFiles = walkRepoFiles(repoRoot, ["src/web/src"], (rel) => isProductionTsOrTsx(rel))
  const tsxFiles = allCodeFiles.filter(({ file }) => isProductionTsx(file))
  const cssFiles = walkRepoFiles(repoRoot, ["src/web/src"], (rel) => rel.endsWith(".css"))
  const importsByFile = buildExportedStringConstImports(repoRoot, allCodeFiles)

  const violations: PrimitiveTouchAndTabsViolation[] = []
  const rawTablistFiles: string[] = []

  for (const { file, source } of tsxFiles) {
    const res = findTsxViolationsInSource(file, source, importsByFile.get(file))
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
