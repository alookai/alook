import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { stripCssComments } from "./css-scan-utils"
import {
  SRC_ROOT,
  extractClassStrings,
  getJsxAttribute,
  jsxTagName,
  parseTs,
  parseTsFixture,
  resolveIdentifierInit,
  resolveRelativeModule,
  splitVariantAndUtility,
  staticStringAttr,
  unwrapTsExpression,
  walkClassExpr,
  walkProductionTs,
} from "./ts-scan-utils"

const DEAD_TABS_LIST_SCROLL_UTILITY_RE = /^(?:scrollbar-none|overflow-x-(?:auto|scroll|hidden|clip))$/
const HORIZONTAL_GRID_COLS_RE = /^grid-cols-\d+$/
const SMALL_STATIC_MAP_LIMIT = 3
const WIDE_STATIC_TRIGGER_MIN = 4

interface TabsListViolation {
  file: string
  line: number
  kind: "dead-scroll-class" | "unwrapped-overflow-risk"
  detail: string
}

function collectClassTokens(attr: ts.JsxAttribute | undefined, fileRel: string): string[] {
  if (!attr?.initializer) return []
  return extractClassStrings(attr.initializer, fileRel)
    .flatMap((chunk) => chunk.split(/\s+/))
    .filter(Boolean)
}

function collectCssModuleImports(sf: ts.SourceFile, fileRel: string): Map<string, string> {
  const map = new Map<string, string>()
  if (!fileRel) return map
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    if (!spec.endsWith(".module.css")) continue
    const defaultName = stmt.importClause?.name?.text
    if (!defaultName) continue
    const resolved = resolveRelativeModule(fileRel, spec)
    if (resolved) map.set(defaultName, resolved)
  }
  return map
}

function cssModuleClassHasOverflowXAuto(cssRel: string, cssClass: string): boolean {
  const fullPath = path.join(SRC_ROOT, cssRel)
  if (!existsSync(fullPath)) return false
  const clean = stripCssComments(readFileSync(fullPath, "utf8"))
  const escaped = cssClass.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const blockRe = new RegExp(`\\.${escaped}(?![\\w-])[^{]*\\{([^}]*)\\}`, "g")
  let match: RegExpExecArray | null
  while ((match = blockRe.exec(clean)) !== null) {
    if (/overflow-x\s*:\s*auto\b/i.test(match[1] ?? "")) return true
  }
  return false
}

function isScrollablePropTrue(attrs: ts.JsxAttributes): boolean {
  const attr = getJsxAttribute(attrs, "scrollable")
  if (!attr) return false
  if (!attr.initializer) return true
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapTsExpression(attr.initializer.expression)
    return expr.kind === ts.SyntaxKind.TrueKeyword
  }
  return false
}

function isVerticalTabsAncestor(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent
  while (cur) {
    if (ts.isJsxElement(cur) && jsxTagName(cur.openingElement.tagName) === "Tabs") {
      const ori = staticStringAttr(getJsxAttribute(cur.openingElement.attributes, "orientation"))
      return ori === "vertical"
    }
    cur = cur.parent
  }
  return false
}

function isBoundedGridList(tokens: readonly string[]): boolean {
  const utilities = tokens.map((token) => splitVariantAndUtility(token).utility)
  return utilities.includes("grid") && utilities.some((u) => HORIZONTAL_GRID_COLS_RE.test(u))
}

function hasGlowSafeHorizontalScrollWrapper(
  tabsListEl: ts.JsxElement,
  fileRel: string,
  moduleImports: Map<string, string>,
): boolean {
  const parent = tabsListEl.parent
  if (!ts.isJsxElement(parent)) return false
  const tag = jsxTagName(parent.openingElement.tagName)
  if (tag === "Tabs") return false
  if (tag === "ScrollAreaContent" || tag === "ScrollAreaViewport") return true

  const classAttr = getJsxAttribute(parent.openingElement.attributes, "className")
  if (!classAttr?.initializer) return false

  const strings: string[] = []
  const moduleRefs: Array<{ cssFile: string; cssClass: string }> = []
  walkClassExpr(classAttr.initializer, fileRel, { strings, moduleImports, moduleRefs })

  if (moduleRefs.some((ref) => cssModuleClassHasOverflowXAuto(ref.cssFile, ref.cssClass))) {
    return true
  }

  const utilities = strings
    .flatMap((chunk) => chunk.split(/\s+/))
    .filter(Boolean)
    .map((token) => splitVariantAndUtility(token).utility)

  return (
    utilities.includes("overflow-x-auto")
    && utilities.includes("scrollbar-none")
    && utilities.includes("py-2")
    && utilities.includes("-my-2")
  )
}

function resolveStaticArrayLength(expr: ts.Expression, fileRel: string): number | null {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isArrayLiteralExpression(unwrapped)) return unwrapped.elements.length
  if (ts.isIdentifier(unwrapped)) {
    const resolved = resolveIdentifierInit(unwrapped, fileRel)
    if (resolved) {
      const init = unwrapTsExpression(resolved.init)
      if (ts.isArrayLiteralExpression(init)) return init.elements.length
    }
  }
  return null
}

function analyzeTabsListChildren(
  tabsListEl: ts.JsxElement,
  fileRel: string,
): { staticTriggerCount: number; hasUnboundedMap: boolean } {
  let staticTriggerCount = 0
  let hasUnboundedMap = false

  const scan = (node: ts.Node, inMapCallback: boolean): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (jsxTagName(node.tagName) === "TabsTrigger" && !inMapCallback) {
        staticTriggerCount += 1
      }
    }
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "map"
    ) {
      const len = resolveStaticArrayLength(node.expression.expression, fileRel)
      if (len === null || len > SMALL_STATIC_MAP_LIMIT) {
        hasUnboundedMap = true
      }
      for (const arg of node.arguments) scan(arg, true)
      return
    }
    ts.forEachChild(node, (child) => scan(child, inMapCallback))
  }

  for (const child of tabsListEl.children) scan(child, false)
  return { staticTriggerCount, hasUnboundedMap }
}

function scanTabsListOverflowViolations(sf: ts.SourceFile, fileRel: string): TabsListViolation[] {
  const violations: TabsListViolation[] = []
  const moduleImports = collectCssModuleImports(sf, fileRel)

  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node) && jsxTagName(node.openingElement.tagName) === "TabsList") {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const attrs = node.openingElement.attributes
      const tokens = collectClassTokens(getJsxAttribute(attrs, "className"), fileRel)

      for (const token of tokens) {
        const { utility } = splitVariantAndUtility(token)
        if (DEAD_TABS_LIST_SCROLL_UTILITY_RE.test(utility)) {
          violations.push({
            file: fileRel,
            line,
            kind: "dead-scroll-class",
            detail: `Remove dead "${token}" from <TabsList>; use <TabsList scrollable> instead`,
          })
        }
      }

      if (!isVerticalTabsAncestor(node) && !isBoundedGridList(tokens)) {
        const { staticTriggerCount, hasUnboundedMap } = analyzeTabsListChildren(node, fileRel)
        const needsScroll = hasUnboundedMap || staticTriggerCount >= WIDE_STATIC_TRIGGER_MIN
        if (
          needsScroll
          && !isScrollablePropTrue(attrs)
          && !hasGlowSafeHorizontalScrollWrapper(node, fileRel, moduleImports)
        ) {
          violations.push({
            file: fileRel,
            line,
            kind: "unwrapped-overflow-risk",
            detail: hasUnboundedMap
              ? "Dynamic horizontal <TabsList> must set `scrollable` or use a glow-safe horizontal scroll wrapper"
              : `Wide horizontal <TabsList> (${staticTriggerCount} triggers) must set \`scrollable\` or wrap`,
          })
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

describe("TabsList horizontal overflow static contract", () => {
  it("forbids dead scroll classes on TabsList and requires scrollable protection on dynamic/wide lists", () => {
    const violations = walkProductionTs(SRC_ROOT)
      .filter((rel) => rel.endsWith(".tsx"))
      .flatMap((rel) => scanTabsListOverflowViolations(parseTs(rel), rel))

    expect(violations).toEqual([])
  })

  it("catches dead scroll classes and unprotected dynamic or wide horizontal TabsLists", () => {
    const bad = parseTsFixture(
      `
        export function Bad({ items }: { items: string[] }) {
          return (
            <div>
              <Tabs defaultValue="a">
                <TabsList className="scrollbar-none overflow-x-auto">
                  <TabsTrigger value="a">A</TabsTrigger>
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <TabsList>
                  {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <TabsList>
                  <TabsTrigger value="a">One</TabsTrigger>
                  <TabsTrigger value="b">Two</TabsTrigger>
                  <TabsTrigger value="c">Three</TabsTrigger>
                  <TabsTrigger value="d">Four</TabsTrigger>
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <div className="overflow-x-auto scrollbar-none">
                  <TabsList>
                    {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                  </TabsList>
                </div>
              </Tabs>
            </div>
          )
        }
      `,
      "bad.tsx",
    )

    const hits = scanTabsListOverflowViolations(bad, "")
    expect(hits.map((h) => h.kind)).toEqual([
      "dead-scroll-class",
      "dead-scroll-class",
      "unwrapped-overflow-risk",
      "unwrapped-overflow-risk",
      "unwrapped-overflow-risk",
    ])
  })

  it("allows scrollable TabsList, glow-safe wrappers, vertical Tabs, bounded grids, and compact lists", () => {
    const good = parseTsFixture(
      `
        const TWO_ITEMS = ["a", "b"] as const
        export function Good({ items }: { items: string[] }) {
          return (
            <div>
              <Tabs defaultValue="a">
                <TabsList scrollable>
                  {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <div className="max-w-full overflow-x-auto scrollbar-none py-2 -my-2">
                  <TabsList className="w-max max-w-none flex-nowrap">
                    {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                  </TabsList>
                </div>
              </Tabs>
              <Tabs orientation="vertical" defaultValue="a">
                <TabsList>
                  {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <TabsList className="grid w-full grid-cols-3">
                  {items.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <TabsList>
                  {TWO_ITEMS.map((item) => <TabsTrigger key={item} value={item}>{item}</TabsTrigger>)}
                </TabsList>
              </Tabs>
              <Tabs defaultValue="a">
                <TabsList>
                  <TabsTrigger value="a">One</TabsTrigger>
                  <TabsTrigger value="b">Two</TabsTrigger>
                  <TabsTrigger value="c">Three</TabsTrigger>
                </TabsList>
              </Tabs>
            </div>
          )
        }
      `,
      "good.tsx",
    )

    expect(scanTabsListOverflowViolations(good, "")).toEqual([])
  })
})
