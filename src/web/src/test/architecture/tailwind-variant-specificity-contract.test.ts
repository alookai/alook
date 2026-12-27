import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findClose,
  listCssFiles,
  parseCssDecls,
  scanTopLevel,
  splitTopLevel,
  stripCssComments,
} from "./css-scan-utils"
import {
  findConstInit,
  parseTs,
  parseTsFixture,
  resolveRelativeModule,
  SRC_ROOT,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

type GuardedPrimitive = "TabsList" | "SelectTrigger"

interface SpecificityViolation {
  file: string
  line: number
  component: GuardedPrimitive
  token: string
}

const PRIMITIVE_SOURCES: Record<GuardedPrimitive, string> = {
  TabsList: "components/ui/tabs.tsx",
  SelectTrigger: "components/ui/select.tsx",
}

function splitVariantAndUtility(token: string): { variants: string[]; utility: string } {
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

function isDisallowedHeightToken(component: GuardedPrimitive, rawToken: string): boolean {
  const token = rawToken.trim()
  if (!token) return false
  const { variants, utility } = splitVariantAndUtility(token)
  if (!/^h-/.test(utility)) return false
  if (component === "TabsList") {
    return !variants.some(
      (variant) =>
        variant === "group-data-horizontal/tabs"
        || variant === "group-data-vertical/tabs"
        || /^data-\[orientation=(?:horizontal|vertical)\]$/.test(variant),
    )
  }
  return !variants.some(
    (variant) => variant === "data-[size=sm]" || variant === "data-[size=default]",
  )
}

function resolveImportedConst(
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

interface ClassExprSink {
  strings?: string[]
  moduleImports?: Map<string, string>
  moduleRefs?: Array<{ cssFile: string; cssClass: string }>
}

function walkClassExpr(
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
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const cssFile = sink.moduleImports?.get(node.expression.text)
    if (cssFile) sink.moduleRefs?.push({ cssFile, cssClass: node.name.text })
    return
  }
  if (
    ts.isElementAccessExpression(node)
    && ts.isIdentifier(node.expression)
    && node.argumentExpression
  ) {
    const arg = unwrapTsExpression(node.argumentExpression)
    if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
      const cssFile = sink.moduleImports?.get(node.expression.text)
      if (cssFile) sink.moduleRefs?.push({ cssFile, cssClass: arg.text })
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
    const callee = ts.isIdentifier(node.expression) ? node.expression.text : ""
    if (callee === "cn" || callee === "clsx" || callee === "twMerge") {
      for (const arg of node.arguments) walkClassExpr(arg, fileRel, sink, visited)
    }
    return
  }
  if (ts.isIdentifier(node)) {
    const key = `${fileRel}:${node.text}`
    if (visited.has(key)) return
    visited.add(key)
    const local = findConstInit(node.text, node)
    if (local && !local.destructuredProp) {
      walkClassExpr(local.init, fileRel, sink, visited)
      return
    }
    if (fileRel) {
      const imported = resolveImportedConst(fileRel, node.text, node.getSourceFile())
      if (imported) walkClassExpr(imported.init, imported.file, sink, visited)
    }
  }
}

function extractClassStrings(node: ts.Node, fileRel: string): string[] {
  const strings: string[] = []
  walkClassExpr(node, fileRel, { strings })
  return strings
}

function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

function collectPrimitiveBindings(sf: ts.SourceFile, fileRel: string): Map<string, GuardedPrimitive> {
  const bindings = new Map<string, GuardedPrimitive>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const resolved = fileRel ? resolveRelativeModule(fileRel, spec) : null
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      const imported = el.propertyName ? el.propertyName.text : el.name.text
      if (imported !== "TabsList" && imported !== "SelectTrigger") continue
      const expectedTarget = PRIMITIVE_SOURCES[imported]
      const matchesSource = resolved === expectedTarget
        || (!fileRel && (spec === "@/components/ui/tabs" || spec === "@/components/ui/select"))
      if (matchesSource) bindings.set(el.name.text, imported)
    }
  }

  // Also detect local thin wrapper components in the same file forwarding props.className -> <TabsList> / <SelectTrigger>.
  const findWrappers = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      let wrapped: GuardedPrimitive | null = null
      const walkBody = (inner: ts.Node): void => {
        if (wrapped) return
        if (
          (ts.isJsxOpeningElement(inner) || ts.isJsxSelfClosingElement(inner))
          && ts.isIdentifier(inner.tagName)
        ) {
          const target = bindings.get(inner.tagName.text)
          if (target) {
            const classAttr = getJsxAttribute(inner.attributes, "className")
            if (classAttr?.initializer && ts.isJsxExpression(classAttr.initializer) && classAttr.initializer.expression) {
              const text = classAttr.initializer.expression.getText(sf)
              if (text === "className" || text.endsWith(".className")) wrapped = target
            }
          }
        }
        ts.forEachChild(inner, walkBody)
      }
      walkBody(node.body)
      if (wrapped) bindings.set(node.name.text, wrapped)
    }
    ts.forEachChild(node, findWrappers)
  }
  findWrappers(sf)
  return bindings
}

function scanSourceForSpecificityDefeats(sf: ts.SourceFile, fileRel: string): SpecificityViolation[] {
  const bindings = collectPrimitiveBindings(sf, fileRel)
  if (bindings.size === 0) return []
  const violations: SpecificityViolation[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && ts.isIdentifier(node.tagName)
    ) {
      const primitive = bindings.get(node.tagName.text)
      if (primitive) {
        const classAttr = getJsxAttribute(node.attributes, "className")
        if (classAttr?.initializer) {
          const literals = extractClassStrings(classAttr.initializer, fileRel)
          for (const literal of literals) {
            for (const token of literal.split(/\s+/)) {
              if (isDisallowedHeightToken(primitive, token)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
                violations.push({ file: fileRel || sf.fileName, line, component: primitive, token })
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

const CONTAINER_ROOT_RE = /^@container(?:-(?:normal|size))?(?:\/[^\s:]+)?$/
const CONTAINER_QUERY_VARIANT_RE =
  /^@(?:(?:min|max)-)?(?:[0-9]*xs|sm|md|lg|[0-9]*xl|\[[^\]]+\])(?:\/[^\s:]+)?$/
const VIEWPORT_BREAKPOINT_VARIANT_RE = /^(?:(?:min|max)-)?(?:sm|md|lg|xl|2xl|\[[^\]]+\])$/
const VISIBILITY_UTILITY_RE = new RegExp(
  "^(?:hidden|sr-only|not-sr-only|block|inline-block|inline|flex|inline-flex|"
    + "grid|inline-grid|table|inline-table|contents|invisible|visible)$",
)

interface ContainerViewportViolation {
  file: string
  line: number
  token: string
}

interface SubtreeBucket {
  hasCqUtility: boolean
  viewportHits: ContainerViewportViolation[]
}

function isClassAttribute(node: ts.JsxAttribute): boolean {
  return ts.isIdentifier(node.name)
    && (node.name.text === "className" || node.name.text.endsWith("ClassName"))
}

function scanContainerViewportVisibilityMix(
  sf: ts.SourceFile,
  fileRel: string,
): ContainerViewportViolation[] {
  const buckets: SubtreeBucket[] = []
  const newBucket = (): SubtreeBucket => {
    const bucket: SubtreeBucket = { hasCqUtility: false, viewportHits: [] }
    buckets.push(bucket)
    return bucket
  }

  const recordAttrs = (attrs: ts.JsxAttributes, bucket: SubtreeBucket): boolean => {
    let declaresContainer = false
    for (const prop of attrs.properties) {
      if (!ts.isJsxAttribute(prop) || !isClassAttribute(prop) || !prop.initializer) continue
      const line = sf.getLineAndCharacterOfPosition(prop.getStart(sf)).line + 1
      for (const literal of extractClassStrings(prop.initializer, fileRel)) {
        for (const rawToken of literal.split(/\s+/)) {
          const token = rawToken.trim()
          if (!token) continue
          const { variants, utility } = splitVariantAndUtility(token)
          if (CONTAINER_ROOT_RE.test(utility)) declaresContainer = true
          const hasCqVariant = variants.some((v) => CONTAINER_QUERY_VARIANT_RE.test(v))
          if (hasCqVariant) bucket.hasCqUtility = true
          const hasVpVariant = variants.some((v) => VIEWPORT_BREAKPOINT_VARIANT_RE.test(v))
          if (hasVpVariant && !hasCqVariant && VISIBILITY_UTILITY_RE.test(utility)) {
            bucket.viewportHits.push({ file: fileRel || sf.fileName, line, token })
          }
        }
      }
    }
    return declaresContainer
  }

  const visit = (node: ts.Node, activeBucket: SubtreeBucket): void => {
    if (
      (ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node))
      && node.body
    ) {
      const fnBucket = newBucket()
      ts.forEachChild(node.body, (child) => visit(child, fnBucket))
      return
    }
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement
      const probe: SubtreeBucket = { hasCqUtility: false, viewportHits: [] }
      const isContainerRoot = recordAttrs(opening.attributes, probe)
      const target = isContainerRoot ? newBucket() : activeBucket
      if (probe.hasCqUtility) target.hasCqUtility = true
      target.viewportHits.push(...probe.viewportHits)
      for (const child of node.children) visit(child, target)
      return
    }
    if (ts.isJsxSelfClosingElement(node)) {
      recordAttrs(node.attributes, activeBucket)
      return
    }
    ts.forEachChild(node, (child) => visit(child, activeBucket))
  }

  visit(sf, newBucket())
  return buckets.flatMap((b) => (b.hasCqUtility ? b.viewportHits : []))
}

interface UnlayeredBoxShadowRule {
  selector: string
  order: number
}

interface HoverFocusSpecificityViolation {
  file: string
  cssClass: string
  darkMode: string | null
  reason: string
}

interface CssModuleFocusShadowAnalysis {
  unlayeredBoxShadowClasses: Set<string>
  hoverFocusViolations: HoverFocusSpecificityViolation[]
}

interface CssModuleFocusCollisionViolation {
  file: string
  line: number
  cssFile: string
  cssClass: string
  tailwindToken: string
}

const DARK_MODE_SELECTOR_RE = /\.dark\b|\[data-(?:color|theme|tn)-mode=["']dark["']\]/g

function expandNestedSelectors(parents: string[], nestedList: string[]): string[] {
  const out: string[] = []
  for (const parent of parents) {
    for (const rawNested of nestedList) {
      const nested = rawNested.trim()
      if (!nested) continue
      if (!parent) out.push(nested)
      else if (nested.includes("&")) out.push(nested.replaceAll("&", parent))
      else out.push(`${parent} ${nested}`)
    }
  }
  return out
}

function collectUnlayeredBoxShadowRules(
  css: string,
  inLayer = false,
  state = { order: 0 },
  out: UnlayeredBoxShadowRule[] = [],
  parentSelectors: string[] = [""],
): UnlayeredBoxShadowRule[] {
  let i = 0
  let ownDecls = ""
  const emitOwnDecls = (): void => {
    if (inLayer || !ownDecls.trim()) return
    const resolvedParents = parentSelectors.filter(Boolean)
    if (resolvedParents.length === 0) return
    if (parseCssDecls(ownDecls).some((d) => d.property === "box-shadow")) {
      state.order += 1
      for (const sel of resolvedParents) out.push({ selector: sel, order: state.order })
    }
    ownDecls = ""
  }

  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1
    if (i >= css.length) break
    const start = i
    const end = scanTopLevel(css, i, (_idx, ch) => ch === "{" || ch === ";")
    const header = css.slice(start, end).trim()
    if (end >= css.length || css[end] === ";") {
      if (header && !header.startsWith("@")) ownDecls += `${header};`
      i = end + 1
      continue
    }
    emitOwnDecls()
    const close = findClose(css, end, "{", "}")
    const body = css.slice(end + 1, close - 1)
    i = close

    if (header.startsWith("@")) {
      const isLayer = /^@layer\b/i.test(header)
      if (/^@(?:media|supports|layer|container|scope|starting-style)\b/i.test(header)) {
        collectUnlayeredBoxShadowRules(body, inLayer || isLayer, state, out, parentSelectors)
      }
      continue
    }

    const expanded = expandNestedSelectors(parentSelectors, splitTopLevel(header, ","))
    collectUnlayeredBoxShadowRules(body, inLayer, state, out, expanded)
  }
  emitOwnDecls()
  return out
}

function splitCombinatorParts(selector: string): string[] {
  const parts: string[] = []
  let start = 0
  scanTopLevel(selector, 0, (idx, ch) => {
    if (!/[\s>+~]/.test(ch)) return
    const part = selector.slice(start, idx).trim()
    if (part) parts.push(part)
    start = idx + 1
  })
  const tail = selector.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

function extractLocalClassesFromCompound(compound: string, out = new Set<string>()): Set<string> {
  for (let i = 0; i < compound.length; ) {
    const ch = compound[i]!
    if (ch === "[") {
      i = findClose(compound, i, "[", "]")
      continue
    }
    if (ch === ":") {
      const fnMatch = /^:([a-zA-Z-]+)\(/.exec(compound.slice(i))
      if (fnMatch) {
        const openIdx = i + fnMatch[1]!.length + 1
        const closeIdx = findClose(compound, openIdx, "(", ")")
        const fnName = fnMatch[1]!.toLowerCase()
        if (fnName === "is" || fnName === "where") {
          for (const inner of splitTopLevel(compound.slice(openIdx + 1, closeIdx - 1), ",")) {
            const innerSubject = splitCombinatorParts(inner).at(-1)
            if (innerSubject) extractLocalClassesFromCompound(innerSubject, out)
          }
        }
        i = closeIdx
        continue
      }
    }
    if (ch === ".") {
      const clsMatch = /^\.([a-zA-Z_][a-zA-Z0-9_-]*)/.exec(compound.slice(i))
      if (clsMatch) {
        out.add(clsMatch[1]!)
        i += clsMatch[0].length
        continue
      }
    }
    i += 1
  }
  return out
}

function extractDarkModeMarkers(selector: string): string[] {
  const markers = new Set<string>()
  for (const dm of selector.matchAll(DARK_MODE_SELECTOR_RE)) {
    markers.add(dm[0].replace(/'/g, '"'))
  }
  return [...markers]
}

function recordMaxOrder(
  outer: Map<string, Map<string, number>>,
  cls: string,
  mode: string,
  order: number,
): void {
  let inner = outer.get(cls)
  if (!inner) {
    inner = new Map()
    outer.set(cls, inner)
  }
  inner.set(mode, Math.max(inner.get(mode) ?? 0, order))
}

function analyzeCssModuleBoxShadows(
  cssSource: string,
  fileLabel: string,
): CssModuleFocusShadowAnalysis {
  const rules = collectUnlayeredBoxShadowRules(stripCssComments(cssSource))
  const unlayeredBoxShadowClasses = new Set<string>()
  const baseFocusVisibleMaxOrder = new Map<string, number>()
  const baseHoverMaxOrder = new Map<string, number>()
  const darkHoverMaxOrder = new Map<string, Map<string, number>>()
  const darkFocusVisibleMaxOrder = new Map<string, Map<string, number>>()

  for (const rule of rules) {
    const subject = splitCombinatorParts(rule.selector).at(-1)
    if (!subject) continue
    const classes = extractLocalClassesFromCompound(subject)
    if (classes.size === 0) continue

    const hasFv = /:focus-visible\b/.test(subject)
    const hasHover = /:hover\b/.test(subject)
    const darkMarkers = extractDarkModeMarkers(rule.selector)

    for (const cls of classes) {
      unlayeredBoxShadowClasses.add(cls)
      if (hasFv) {
        if (darkMarkers.length === 0) {
          baseFocusVisibleMaxOrder.set(cls, Math.max(baseFocusVisibleMaxOrder.get(cls) ?? 0, rule.order))
        } else {
          for (const dm of darkMarkers) recordMaxOrder(darkFocusVisibleMaxOrder, cls, dm, rule.order)
        }
      }
      if (hasHover) {
        if (darkMarkers.length === 0) {
          baseHoverMaxOrder.set(cls, Math.max(baseHoverMaxOrder.get(cls) ?? 0, rule.order))
        } else {
          for (const dm of darkMarkers) recordMaxOrder(darkHoverMaxOrder, cls, dm, rule.order)
        }
      }
    }
  }

  const hoverFocusViolations: HoverFocusSpecificityViolation[] = []
  for (const [cls, hoverOrder] of baseHoverMaxOrder) {
    const fvOrder = baseFocusVisibleMaxOrder.get(cls)
    if (fvOrder !== undefined && fvOrder < hoverOrder) {
      hoverFocusViolations.push({
        file: fileLabel,
        cssClass: cls,
        darkMode: null,
        reason: `.${cls}:hover appears after .${cls}:focus-visible`,
      })
    }
  }
  for (const [cls, darkHoverModes] of darkHoverMaxOrder) {
    if (!baseFocusVisibleMaxOrder.has(cls)) continue
    const darkFvModes = darkFocusVisibleMaxOrder.get(cls)
    for (const [darkMode, hoverOrder] of darkHoverModes) {
      const fvOrder = darkFvModes?.get(darkMode)
      if (fvOrder === undefined) {
        hoverFocusViolations.push({
          file: fileLabel,
          cssClass: cls,
          darkMode,
          reason: `missing ${darkMode} .${cls}:focus-visible box-shadow override`,
        })
      } else if (fvOrder < hoverOrder) {
        hoverFocusViolations.push({
          file: fileLabel,
          cssClass: cls,
          darkMode,
          reason: `${darkMode} .${cls}:hover appears after :focus-visible`,
        })
      }
    }
  }

  return { unlayeredBoxShadowClasses, hoverFocusViolations }
}

function scanTsxCssModuleFocusRingCollisions(
  sf: ts.SourceFile,
  fileRel: string,
  cssAnalyses: Map<string, CssModuleFocusShadowAnalysis>,
): CssModuleFocusCollisionViolation[] {
  const moduleImports = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const cssRel = !spec.endsWith(".module.css")
      ? null
      : fileRel ? resolveRelativeModule(fileRel, spec) : spec
    if (!cssRel || !cssAnalyses.has(cssRel)) continue
    const defaultName = stmt.importClause?.name?.text
    if (defaultName) moduleImports.set(defaultName, cssRel)
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) {
      moduleImports.set(bindings.name.text, cssRel)
    }
  }
  if (moduleImports.size === 0) return []

  const violations: CssModuleFocusCollisionViolation[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && isClassAttribute(node) && node.initializer) {
      const strings: string[] = []
      const moduleRefs: Array<{ cssFile: string; cssClass: string }> = []
      walkClassExpr(node.initializer, fileRel, { strings, moduleImports, moduleRefs })

      const focusRingTokens: string[] = []
      for (const literal of strings) {
        for (const rawToken of literal.split(/\s+/)) {
          const token = rawToken.trim()
          if (!token) continue
          const { variants, utility } = splitVariantAndUtility(token)
          if (variants.includes("focus-visible") && /^(?:inset-)?ring(?:-|$)/.test(utility)) {
            focusRingTokens.push(token)
          }
        }
      }
      if (focusRingTokens.length > 0 && moduleRefs.length > 0) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        const seen = new Set<string>()
        for (const ref of moduleRefs) {
          const analysis = cssAnalyses.get(ref.cssFile)
          if (!analysis?.unlayeredBoxShadowClasses.has(ref.cssClass)) continue
          const key = `${ref.cssFile}:${ref.cssClass}`
          if (seen.has(key)) continue
          seen.add(key)
          violations.push({
            file: fileRel || sf.fileName,
            line,
            cssFile: ref.cssFile,
            cssClass: ref.cssClass,
            tailwindToken: focusRingTokens[0]!,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

describe("Tailwind variant specificity contract for TabsList and SelectTrigger", () => {
  it("stays coupled to the variant-prefixed height classes in TabsList and SelectTrigger", () => {
    const tabsText = parseTs("components/ui/tabs.tsx").getFullText()
    const selectText = parseTs("components/ui/select.tsx").getFullText()
    expect(tabsText).toContain("group-data-horizontal/tabs:h-8")
    expect(tabsText).toContain("group-data-horizontal/tabs:h-7")
    expect(selectText).toContain("data-[size=default]:h-8")
    expect(selectText).toContain("data-[size=sm]:h-7")
  })

  it("forbids plain unprefixed h-* height overrides on every production TabsList and SelectTrigger", () => {
    const violations: SpecificityViolation[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (fileRel === "components/ui/tabs.tsx" || fileRel === "components/ui/select.tsx") continue
      violations.push(...scanSourceForSpecificityDefeats(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches synthetic plain and responsive h-* overrides across direct, const, and wrapper call sites", () => {
    const badFixture = parseTsFixture(`
      import { TabsList as MyTabsList } from "@/components/ui/tabs"
      import { SelectTrigger } from "@/components/ui/select"

      const CONTROL = "h-11 sm:h-8"
      function FieldSelect(props: { className: string }) {
        return <SelectTrigger className={props.className} />
      }

      export function Demo() {
        return (
          <>
            <MyTabsList className="h-auto w-fit" />
            <MyTabsList className="sm:h-9" />
            <SelectTrigger size="sm" className="h-8 w-full" />
            <FieldSelect className={\`\${CONTROL} w-full\`} />
          </>
        )
      }
    `, "bad-fixture.tsx")

    expect(scanSourceForSpecificityDefeats(badFixture, "").map((v) => `${v.component}:${v.token}`)).toEqual([
      "TabsList:h-auto",
      "TabsList:sm:h-9",
      "SelectTrigger:h-8",
      "SelectTrigger:h-11",
      "SelectTrigger:sm:h-8",
    ])

    const goodFixture = parseTsFixture(`
      import { TabsList } from "@/components/ui/tabs"
      import { SelectTrigger } from "@/components/ui/select"

      export function Good() {
        return (
          <>
            <TabsList className="w-fit group-data-horizontal/tabs:h-auto sm:group-data-horizontal/tabs:h-9" />
            <SelectTrigger size="sm" className="min-h-9 w-full data-[size=sm]:h-8 sm:data-[size=sm]:h-7" />
          </>
        )
      }
    `, "good-fixture.tsx")

    expect(scanSourceForSpecificityDefeats(goodFixture, "")).toEqual([])
  })
})

describe("@container vs viewport visibility breakpoint contract", () => {
  it("forbids mixing @container + container-query utilities with viewport visibility in src/web/src", () => {
    const violations: ContainerViewportViolation[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      violations.push(...scanContainerViewportVisibilityMix(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches synthetic PR #2846 @container, @min-*, extracted-child, and sibling visibility cases", () => {
    const badFixture = parseTsFixture(`
      const DESKTOP_ONLY = "hidden md:flex"
      export function BrokenCard() {
        return (
          <div className="@container flex flex-col">
            <div className="@max-md:grid">
              <span className="sm:hidden">Context</span>
              <span className="md:hidden">Narrow</span>
              <span className="max-sm:hidden">Desktop</span>
              <span className="max-md:hidden">Wide</span>
              <span className="min-[640px]:hidden">Arbitrary</span>
              <span className="sm:sr-only">Label</span>
              <div className={cn(DESKTOP_ONLY, "items-center")} />
            </div>
          </div>
        )
      }
      export function ExtractedChild() {
        return (
          <div className="@min-4xl:grid-cols-2">
            <span className="max-[640px]:hidden">Child</span>
          </div>
        )
      }
    `, "bad-container.tsx")

    expect(
      scanContainerViewportVisibilityMix(badFixture, "").map((v) => v.token),
    ).toEqual([
      "sm:hidden",
      "md:hidden",
      "max-sm:hidden",
      "max-md:hidden",
      "min-[640px]:hidden",
      "sm:sr-only",
      "md:flex",
      "max-[640px]:hidden",
    ])

    const siblingAndMultiComponentFixture = parseTsFixture(`
      export function PageShell() {
        return (
          <div>
            <header className="sm:hidden">Mobile header</header>
            <div className="@container flex flex-col sm:px-4">
              <div className="@max-md:grid @min-[560px]:flex">
                <span className="@md:sr-only">Context</span>
                <span className="@max-md:hidden">·</span>
              </div>
            </div>
          </div>
        )
      }
      export function CssOnlyContainer() {
        return (
          <aside className="@container/sidebar-list flex flex-col">
            <button type="button" className="sm:hidden">Create channel</button>
          </aside>
        )
      }
      export function GoodUserBar() {
        return (
          <div className="@container/user-bar flex">
            <span className="sm:@max-[208px]/user-bar:hidden">Name</span>
          </div>
        )
      }
      export function SeparateCqSibling() {
        return <div className="grid @min-4xl:grid-cols-2" />
      }
    `, "good-scoping.tsx")
    expect(scanContainerViewportVisibilityMix(siblingAndMultiComponentFixture, "")).toEqual([])
  })
})

describe("unlayered CSS Module box-shadow vs focus-visible:ring* and hover/focus specificity contract", () => {
  it("forbids unlayered .module.css box-shadow collisions with Tailwind focus-visible:ring* across src/web/src", () => {
    const cssAnalyses = new Map<string, CssModuleFocusShadowAnalysis>()
    const hoverFocusViolations: HoverFocusSpecificityViolation[] = []

    for (const fullPath of listCssFiles(SRC_ROOT)) {
      if (!fullPath.endsWith(".module.css")) continue
      const cssRel = path.relative(SRC_ROOT, fullPath).replaceAll("\\", "/")
      const analysis = analyzeCssModuleBoxShadows(readFileSync(fullPath, "utf8"), cssRel)
      cssAnalyses.set(cssRel, analysis)
      hoverFocusViolations.push(...analysis.hoverFocusViolations)
    }

    expect(hoverFocusViolations).toEqual([])

    const collisionViolations: CssModuleFocusCollisionViolation[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      collisionViolations.push(
        ...scanTsxCssModuleFocusRingCollisions(parseTs(fileRel), fileRel, cssAnalyses),
      )
    }
    expect(collisionViolations).toEqual([])
  })

  it("catches synthetic PR #2812 base/nested/bare-dark .module.css box-shadow collisions and hover overrides", () => {
    const brokenCss = `
      .keycap {
        box-shadow: inset 0 1px 0 #fff, 0 2px 0 #b8a586;
      }
      .tileCard[aria-pressed="true"] {
        box-shadow: inset 0 0 0 2px var(--ring);
      }
      .eventBlock:hover {
        box-shadow: 0 0 0 1.5px var(--background), 0 4px 12px rgb(0 0 0 / 20%);
      }
      :global(.dark) .eventBlock:hover,
      [data-tn-mode="dark"] .eventBlock:hover {
        box-shadow: 0 0 0 1.5px var(--background), 0 5px 14px rgb(0 0 0 / 60%);
      }
      .eventBlock:focus-visible {
        box-shadow: inset 0 0 0 2px var(--ring);
      }
      .nestedCard {
        &:focus-visible {
          box-shadow: inset 0 0 0 2px var(--ring);
        }
        &:hover {
          box-shadow: 0 4px 12px rgb(0 0 0 / 20%);
        }
      }
      @layer components {
        .layeredCard:focus-visible {
          box-shadow: 0 0 0 2px var(--ring);
        }
      }
      .outlineOnly:focus-visible {
        outline: 2px solid var(--ring);
      }
    `
    const brokenAnalysis = analyzeCssModuleBoxShadows(brokenCss, "./demo.module.css")
    expect(brokenAnalysis.hoverFocusViolations).toEqual([
      {
        file: "./demo.module.css",
        cssClass: "nestedCard",
        darkMode: null,
        reason: ".nestedCard:hover appears after .nestedCard:focus-visible",
      },
      {
        file: "./demo.module.css",
        cssClass: "eventBlock",
        darkMode: ".dark",
        reason: "missing .dark .eventBlock:focus-visible box-shadow override",
      },
      {
        file: "./demo.module.css",
        cssClass: "eventBlock",
        darkMode: '[data-tn-mode="dark"]',
        reason: 'missing [data-tn-mode="dark"] .eventBlock:focus-visible box-shadow override',
      },
    ])

    const cssMap = new Map([["./demo.module.css", brokenAnalysis]])
    const badTsx = parseTsFixture(`
      import styles from "./demo.module.css"
      const BLOCK_CLS = styles.eventBlock
      export function BrokenWeekView() {
        return (
          <>
            <button type="button" className={cn(styles.keycap, "focus-visible:ring-2")} />
            <button type="button" className={cn(styles.tileCard, "focus-visible:inset-ring-2")} />
            <Item triggerClassName={cn(styles["nestedCard"], "focus-visible:ring-ring")} />
            <button type="button" className={cn(BLOCK_CLS, "dark:focus-visible:ring-2")} />
            <button type="button" className={cn(styles.layeredCard, "focus-visible:ring-2")} />
            <button type="button" className={cn(styles.outlineOnly, "focus-visible:ring-2")} />
            <button type="button" className={cn(styles.keycap, "focus-visible:outline-none")} />
          </>
        )
      }
    `, "broken-week.tsx")

    expect(
      scanTsxCssModuleFocusRingCollisions(badTsx, "", cssMap).map(
        (v) => `${v.cssClass}:${v.tailwindToken}`,
      ),
    ).toEqual([
      "keycap:focus-visible:ring-2",
      "tileCard:focus-visible:inset-ring-2",
      "nestedCard:focus-visible:ring-ring",
      "eventBlock:dark:focus-visible:ring-2",
    ])

    const goodCss = `
      .eventBlock {
        &:hover {
          box-shadow: 0 4px 12px rgb(0 0 0 / 20%);
        }
        &:focus-visible {
          box-shadow: inset 0 0 0 2px var(--ring);
        }
      }
      :global(.dark) .eventBlock:hover,
      :global([data-color-mode="dark"]) .eventBlock:hover {
        box-shadow: 0 5px 14px rgb(0 0 0 / 60%);
      }
      :global(.dark) .eventBlock:focus-visible,
      :global([data-color-mode="dark"]) .eventBlock:focus-visible {
        z-index: 40;
        box-shadow: inset 0 0 0 2px var(--ring);
      }
    `
    expect(analyzeCssModuleBoxShadows(goodCss, "./good.module.css").hoverFocusViolations).toEqual([])
  })
})
