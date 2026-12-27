import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  collectUnlayeredPropertyRules,
  extractLocalClassesFromCompound,
  hasPseudoElement,
  listCssFiles,
  splitCombinatorParts,
  stripCssComments,
  stripNotPseudos,
} from "./css-scan-utils"
import {
  extractClassStrings,
  getJsxAttribute,
  parseTs,
  parseTsFixture,
  resolveRelativeModule,
  splitVariantAndUtility,
  SRC_ROOT,
  walkClassExpr,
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

  // Also detect local thin wrapper components in the same file forwarding props.className.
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
            if (
              classAttr?.initializer
              && ts.isJsxExpression(classAttr.initializer)
              && classAttr.initializer.expression
            ) {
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
          for (const literal of extractClassStrings(classAttr.initializer, fileRel)) {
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
const VIEWPORT_BREAKPOINT_VARIANT_RE =
  /^(?:(?:min|max)-(?:sm|md|lg|xl|2xl|\[[^\]]+\])|sm|md|lg|xl|2xl)$/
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

function isComponentWrapperCallee(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === "memo" || expr.text === "forwardRef"
  if (ts.isPropertyAccessExpression(expr)) {
    return expr.name.text === "memo" || expr.name.text === "forwardRef"
  }
  return false
}

function isStandaloneComponentFunction(node: ts.Node): boolean {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) return true
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
    ) {
      cur = cur.parent
      continue
    }
    if (ts.isCallExpression(cur) && isComponentWrapperCallee(cur.expression)) {
      cur = cur.parent
      continue
    }
    return ts.isVariableDeclaration(cur) || ts.isExportAssignment(cur)
  }
  return false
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

  const visitNonClassAttrs = (attrs: ts.JsxAttributes, target: SubtreeBucket): void => {
    for (const prop of attrs.properties) {
      if (ts.isJsxAttribute(prop) && !isClassAttribute(prop) && prop.initializer) {
        visit(prop.initializer, target)
      }
    }
  }

  const visit = (node: ts.Node, activeBucket: SubtreeBucket): void => {
    if (
      isStandaloneComponentFunction(node)
      && (ts.isFunctionDeclaration(node)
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
      const probe: SubtreeBucket = { hasCqUtility: false, viewportHits: [] }
      const isContainerRoot = recordAttrs(node.openingElement.attributes, probe)
      const target = isContainerRoot ? newBucket() : activeBucket
      if (probe.hasCqUtility) target.hasCqUtility = true
      target.viewportHits.push(...probe.viewportHits)
      visitNonClassAttrs(node.openingElement.attributes, target)
      for (const child of node.children) visit(child, target)
      return
    }
    if (ts.isJsxSelfClosingElement(node)) {
      recordAttrs(node.attributes, activeBucket)
      visitNonClassAttrs(node.attributes, activeBucket)
      return
    }
    ts.forEachChild(node, (child) => visit(child, activeBucket))
  }

  visit(sf, newBucket())
  return buckets.flatMap((b) => (b.hasCqUtility ? b.viewportHits : []))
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
const NON_ZERO_RING_UTILITY_RE = /^(?:inset-)?ring(?:-|$)/
const ZERO_RING_UTILITY_RE = /^(?:inset-)?ring-(?:0|none)$/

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
  const rules = collectUnlayeredPropertyRules(stripCssComments(cssSource), "box-shadow")
  const unlayeredBoxShadowClasses = new Set<string>()
  const baseFvOrder = new Map<string, number>()
  const baseHoverOrder = new Map<string, number>()
  const darkHoverOrder = new Map<string, Map<string, number>>()
  const darkFvOrder = new Map<string, Map<string, number>>()

  for (const rule of rules) {
    const subject = splitCombinatorParts(rule.selector).at(-1)
    if (!subject || hasPseudoElement(subject)) continue
    const classes = extractLocalClassesFromCompound(subject)
    if (classes.size === 0) continue

    const strippedSubject = stripNotPseudos(subject)
    const hasFv = /:focus-visible\b/.test(strippedSubject)
    const hasHover = /:hover\b/.test(strippedSubject)
    const darkModes = [
      ...new Set([...rule.selector.matchAll(DARK_MODE_SELECTOR_RE)].map((m) => m[0].replace(/'/g, '"'))),
    ]

    for (const cls of classes) {
      unlayeredBoxShadowClasses.add(cls)
      if (hasFv) {
        if (darkModes.length === 0) baseFvOrder.set(cls, Math.max(baseFvOrder.get(cls) ?? 0, rule.order))
        else for (const dm of darkModes) recordMaxOrder(darkFvOrder, cls, dm, rule.order)
      }
      if (hasHover) {
        if (darkModes.length === 0) baseHoverOrder.set(cls, Math.max(baseHoverOrder.get(cls) ?? 0, rule.order))
        else for (const dm of darkModes) recordMaxOrder(darkHoverOrder, cls, dm, rule.order)
      }
    }
  }

  const hoverFocusViolations: HoverFocusSpecificityViolation[] = []
  for (const [cls, hoverOrd] of baseHoverOrder) {
    const fvOrd = baseFvOrder.get(cls)
    if (fvOrd !== undefined && fvOrd < hoverOrd) {
      hoverFocusViolations.push({
        file: fileLabel,
        cssClass: cls,
        darkMode: null,
        reason: `.${cls}:hover appears after .${cls}:focus-visible`,
      })
    }
  }
  for (const [cls, darkHoverModes] of darkHoverOrder) {
    const darkFvModes = darkFvOrder.get(cls)
    for (const [darkMode, hoverOrd] of darkHoverModes) {
      const fvOrd = darkFvModes?.get(darkMode)
      if (fvOrd !== undefined && fvOrd < hoverOrd) {
        hoverFocusViolations.push({
          file: fileLabel,
          cssClass: cls,
          darkMode,
          reason: `${darkMode} .${cls}:hover appears after :focus-visible`,
        })
      } else if (fvOrd === undefined && baseFvOrder.has(cls)) {
        hoverFocusViolations.push({
          file: fileLabel,
          cssClass: cls,
          darkMode,
          reason: `missing ${darkMode} .${cls}:focus-visible box-shadow override`,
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
    if (bindings && ts.isNamespaceImport(bindings)) moduleImports.set(bindings.name.text, cssRel)
  }
  if (moduleImports.size === 0) return []

  const violations: CssModuleFocusCollisionViolation[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxAttribute(node) && isClassAttribute(node) && node.initializer) {
      const strings: string[] = []
      const moduleRefs: Array<{ cssFile: string; cssClass: string }> = []
      walkClassExpr(node.initializer, fileRel, { strings, moduleImports, moduleRefs })

      const ringTokens: string[] = []
      for (const literal of strings) {
        for (const rawToken of literal.split(/\s+/)) {
          const token = rawToken.trim()
          if (!token) continue
          const { utility } = splitVariantAndUtility(token)
          if (NON_ZERO_RING_UTILITY_RE.test(utility) && !ZERO_RING_UTILITY_RE.test(utility)) {
            ringTokens.push(token)
          }
        }
      }
      if (ringTokens.length > 0 && moduleRefs.length > 0) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        const seen = new Set<string>()
        for (const ref of moduleRefs) {
          if (!cssAnalyses.get(ref.cssFile)?.unlayeredBoxShadowClasses.has(ref.cssClass)) continue
          const key = `${ref.cssFile}:${ref.cssClass}`
          if (seen.has(key)) continue
          seen.add(key)
          violations.push({
            file: fileRel || sf.fileName,
            line,
            cssFile: ref.cssFile,
            cssClass: ref.cssClass,
            tailwindToken: ringTokens[0]!,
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

  it("catches synthetic PR #2846 @container, @min-*, .map(), render-prop, and extracted-child cases", () => {
    const badFixture = parseTsFixture(`
      const DESKTOP_ONLY = "hidden md:flex"
      export function BrokenCard({ items }: { items: string[] }) {
        return (
          <div className="@container flex flex-col">
            <div className="@max-md:grid">
              <span className="sm:hidden">Context</span>
              <span className="min-[640px]:hidden">Arbitrary</span>
              <span className="sm:sr-only">Label</span>
              <div className={cn(DESKTOP_ONLY, "items-center")} />
              {items.map((item) => <span key={item} className="md:hidden">{item}</span>)}
              <PopoverTrigger render={(props) => <button {...props} className="max-sm:hidden" />} />
            </div>
          </div>
        )
      }
      export const ExtractedChild = memo(() => (
        <div className="@min-4xl:grid-cols-2">
          <span className="max-[640px]:hidden">Child</span>
        </div>
      ))
    `, "bad-container.tsx")

    expect(scanContainerViewportVisibilityMix(badFixture, "").map((v) => v.token)).toEqual([
      "sm:hidden",
      "min-[640px]:hidden",
      "sm:sr-only",
      "md:flex",
      "md:hidden",
      "max-sm:hidden",
      "max-[640px]:hidden",
    ])

    const cleanFixture = parseTsFixture(`
      export function PageShell() {
        return (
          <div>
            <header className="sm:hidden">Mobile header</header>
            <div className="@container flex flex-col sm:px-4">
              <div className="@max-md:grid @min-[560px]:flex [&>svg]:hidden [data-open=true]:block">
                <span className="@md:sr-only">Context</span>
                <span className="@max-md:hidden">·</span>
              </div>
            </div>
          </div>
        )
      }
      export function CssOnlySidebar() {
        return <aside className="@container/sidebar-list"><button className="sm:hidden" /></aside>
      }
      export function GoodUserBar() {
        return <div className="@container/user-bar"><span className="sm:@max-[208px]/user-bar:hidden" /></div>
      }
      export const SeparateCqSibling = () => <div className="grid @min-4xl:grid-cols-2" />
    `, "good-scoping.tsx")
    expect(scanContainerViewportVisibilityMix(cleanFixture, "")).toEqual([])
  })
})

describe("unlayered CSS Module box-shadow vs Tailwind ring* and hover/focus specificity contract", () => {
  it("forbids unlayered .module.css box-shadow collisions with Tailwind ring* across src/web/src", () => {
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

  it("catches synthetic PR #2812 base/nested/dark-only/array/map .module.css box-shadow collisions", () => {
    const brokenCss = `
      .keycap { box-shadow: inset 0 1px 0 #fff, 0 2px 0 #b8a586; }
      .viewport::after { box-shadow: 0 2px 6px rgb(0 0 0 / 20%); }
      .notHover:not(:hover) { box-shadow: 0 1px 2px rgb(0 0 0 / 10%); }
      .notHover:focus-visible { box-shadow: inset 0 0 0 2px var(--ring); }
      .eventBlock:hover { box-shadow: 0 4px 12px rgb(0 0 0 / 20%); }
      :global(.dark) .eventBlock:hover, [data-tn-mode="dark"] .eventBlock:hover {
        box-shadow: 0 5px 14px rgb(0 0 0 / 60%);
      }
      .eventBlock:focus-visible { box-shadow: inset 0 0 0 2px var(--ring); }
      .nestedCard {
        &:focus-visible { box-shadow: inset 0 0 0 2px var(--ring); }
        &:hover { box-shadow: 0 4px 12px rgb(0 0 0 / 20%); }
      }
      :global(.dark) .darkOnly:focus-visible { box-shadow: inset 0 0 0 2px var(--ring); }
      :global(.dark) .darkOnly:hover { box-shadow: 0 5px 14px rgb(0 0 0 / 60%); }
      @layer components { .layeredCard:focus-visible { box-shadow: 0 0 0 2px var(--ring); } }
      .outlineOnly:focus-visible { outline: 2px solid var(--ring); }
    `
    const brokenAnalysis = analyzeCssModuleBoxShadows(brokenCss, "./demo.module.css")
    expect(brokenAnalysis.unlayeredBoxShadowClasses.has("viewport")).toBe(false)
    expect(
      brokenAnalysis.hoverFocusViolations.map((v) => `${v.cssClass}:${v.darkMode ?? "light"}:${v.reason}`),
    ).toEqual([
      "nestedCard:light:.nestedCard:hover appears after .nestedCard:focus-visible",
      "eventBlock:.dark:missing .dark .eventBlock:focus-visible box-shadow override",
      'eventBlock:[data-tn-mode="dark"]:missing [data-tn-mode="dark"] .eventBlock:focus-visible box-shadow override',
      "darkOnly:.dark:.dark .darkOnly:hover appears after :focus-visible",
    ])

    const cssMap = new Map([["./demo.module.css", brokenAnalysis]])
    const badTsx = parseTsFixture(`
      import styles from "./demo.module.css"
      const VARIANT_MAP = { primary: styles.keycap, muted: styles.outlineOnly }
      export function BrokenWeekView({ variant, on }: { variant: "primary" | "muted"; on: boolean }) {
        const joined = [styles.keycap, on && "focus-visible:ring-2"].filter(Boolean).join(" ")
        return (
          <>
            <button className={joined} />
            <button className={clsx({ [styles.nestedCard]: true, "focus-visible:inset-ring-2": on })} />
            <Item triggerClassName={cn(VARIANT_MAP[variant], "ring-2 ring-ring")} />
            <button className={cn(styles.eventBlock, "focus:ring-2")} />
            <button className={cn(styles.keycap, "ring-0 inset-ring-0 ring-none focus-visible:outline-none")} />
            <button className={cn(styles.viewport, "focus-visible:ring-2")} />
            <button className={cn(styles.layeredCard, "focus-visible:ring-2")} />
            <button className={cn(styles.outlineOnly, "focus-visible:ring-2")} />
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
      "nestedCard:focus-visible:inset-ring-2",
      "keycap:ring-2",
      "eventBlock:focus:ring-2",
    ])

    const goodCss = `
      .eventBlock {
        &:hover { box-shadow: 0 4px 12px rgb(0 0 0 / 20%); }
        &:focus-visible { box-shadow: inset 0 0 0 2px var(--ring); }
      }
      :global(.dark) .eventBlock:hover, :global([data-color-mode="dark"]) .eventBlock:hover {
        box-shadow: 0 5px 14px rgb(0 0 0 / 60%);
      }
      :global(.dark) .eventBlock:focus-visible, :global([data-color-mode="dark"]) .eventBlock:focus-visible {
        z-index: 40;
        box-shadow: inset 0 0 0 2px var(--ring);
      }
    `
    expect(analyzeCssModuleBoxShadows(goodCss, "./good.module.css").hoverFocusViolations).toEqual([])
  })
})
