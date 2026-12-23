import ts from "typescript"
import { describe, expect, it } from "vitest"
import { findConstInit, parseTs, parseTsFixture, SRC_ROOT, unwrapTsExpression, walkProductionTs } from "./ts-scan-utils"

const TAILWIND_UNIT_PX = 4
const MIN_MOBILE_TOUCH_TARGET_PX = 44
const ICON_BUTTON_SIZES = ["icon", "icon-xs", "icon-sm", "icon-lg"] as const
const COMPOSITE_TRIGGER_RE = /(?:^|\.)(?:PopoverTrigger|DropdownMenuTrigger|DialogTrigger|DialogClose|SheetTrigger|SheetClose|AlertDialogTrigger|TooltipTrigger|ContextMenuTrigger)$/

function jsxTagName(tagName: ts.JsxTagNameExpression): string {
  if (ts.isIdentifier(tagName)) return tagName.text
  if (ts.isPropertyAccessExpression(tagName)) return `${jsxTagName(tagName.expression)}.${tagName.name.text}`
  return ""
}

function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

function staticStringAttr(attr: ts.JsxAttribute | undefined): string | null {
  if (!attr?.initializer) return null
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapTsExpression(attr.initializer.expression)
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text
  }
  return null
}

function parseButtonVariantClasses(sf: ts.SourceFile): { base: string; sizes: Record<string, string> } {
  let base = ""
  const sizes: Record<string, string> = {}

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "cva"
      && node.arguments.length >= 2
    ) {
      const baseArg = unwrapTsExpression(node.arguments[0]!)
      if (ts.isStringLiteral(baseArg) || ts.isNoSubstitutionTemplateLiteral(baseArg)) {
        base = baseArg.text
      }
      const configArg = unwrapTsExpression(node.arguments[1]!)
      if (ts.isObjectLiteralExpression(configArg)) {
        for (const prop of configArg.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== "variants") continue
          const variantsObj = unwrapTsExpression(prop.initializer)
          if (!ts.isObjectLiteralExpression(variantsObj)) continue
          for (const vProp of variantsObj.properties) {
            if (!ts.isPropertyAssignment(vProp) || !ts.isIdentifier(vProp.name) || vProp.name.text !== "size") continue
            const sizeObj = unwrapTsExpression(vProp.initializer)
            if (!ts.isObjectLiteralExpression(sizeObj)) continue
            for (const sProp of sizeObj.properties) {
              if (!ts.isPropertyAssignment(sProp)) continue
              const key = ts.isIdentifier(sProp.name) || ts.isStringLiteral(sProp.name) ? sProp.name.text : null
              const val = unwrapTsExpression(sProp.initializer)
              if (key && (ts.isStringLiteral(val) || ts.isNoSubstitutionTemplateLiteral(val))) {
                sizes[key] = val.text
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { base, sizes }
}

function computeMobileIconHitBox(baseClasses: string, variantClasses: string): { widthPx: number; heightPx: number; conflictingInsetX0: boolean } {
  const tokens = `${baseClasses} ${variantClasses}`.split(/\s+/).filter(Boolean)
  const hasPseudoHost = tokens.includes("relative")
    && tokens.includes("max-sm:after:absolute")
    && tokens.includes("max-sm:after:content-['']")
  let visualWidthPx = 0
  let visualHeightPx = 0
  let insetXPx = 0
  let insetYPx = 0
  const conflictingInsetX0 = tokens.includes("max-sm:after:inset-x-0")

  for (const token of tokens) {
    const sizeMatch = /^size-(\d+(?:\.\d+)?)$/.exec(token)
    if (sizeMatch) {
      visualWidthPx = Number(sizeMatch[1]) * TAILWIND_UNIT_PX
      visualHeightPx = visualWidthPx
    }
    const wMatch = /^w-(\d+(?:\.\d+)?)$/.exec(token)
    if (wMatch) visualWidthPx = Number(wMatch[1]) * TAILWIND_UNIT_PX
    const hMatch = /^h-(\d+(?:\.\d+)?)$/.exec(token)
    if (hMatch) visualHeightPx = Number(hMatch[1]) * TAILWIND_UNIT_PX

    if (!hasPseudoHost) continue
    const bothInset = /^max-sm:after:-inset-(\d+(?:\.\d+)?)$/.exec(token)
    if (bothInset) {
      insetXPx = Number(bothInset[1]) * TAILWIND_UNIT_PX
      insetYPx = insetXPx
    }
    const xInset = /^max-sm:after:-inset-x-(\d+(?:\.\d+)?)$/.exec(token)
    if (xInset) insetXPx = Number(xInset[1]) * TAILWIND_UNIT_PX
    const yInset = /^max-sm:after:-inset-y-(\d+(?:\.\d+)?)$/.exec(token)
    if (yInset) insetYPx = Number(yInset[1]) * TAILWIND_UNIT_PX
  }

  return {
    widthPx: visualWidthPx + (conflictingInsetX0 ? 0 : insetXPx * 2),
    heightPx: visualHeightPx + insetYPx * 2,
    conflictingInsetX0,
  }
}

function findIconButtonTriggerViolations(sf: ts.SourceFile, fileLabel: string): string[] {
  const iconButtonNames = new Set<string>(["IconButton"])
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!stmt.moduleSpecifier.text.endsWith("/icon-button") && stmt.moduleSpecifier.text !== "./icon-button") continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = el.propertyName ? el.propertyName.text : el.name.text
        if (imported === "IconButton") iconButtonNames.add(el.name.text)
      }
    }
  }

  const containsIconButtonInRenderExpr = (expr: ts.Expression, seen = new Set<string>()): boolean => {
    const unwrapped = unwrapTsExpression(expr)
    if (ts.isJsxElement(unwrapped)) {
      const tag = jsxTagName(unwrapped.openingElement.tagName)
      if (iconButtonNames.has(tag)) return true
      if (!COMPOSITE_TRIGGER_RE.test(tag)) {
        const nestedRender = getJsxAttribute(unwrapped.openingElement.attributes, "render")
        if (nestedRender?.initializer && ts.isJsxExpression(nestedRender.initializer) && nestedRender.initializer.expression) {
          return containsIconButtonInRenderExpr(nestedRender.initializer.expression, seen)
        }
      }
    }
    if (ts.isJsxSelfClosingElement(unwrapped)) {
      const tag = jsxTagName(unwrapped.tagName)
      if (iconButtonNames.has(tag)) return true
      if (!COMPOSITE_TRIGGER_RE.test(tag)) {
        const nestedRender = getJsxAttribute(unwrapped.attributes, "render")
        if (nestedRender?.initializer && ts.isJsxExpression(nestedRender.initializer) && nestedRender.initializer.expression) {
          return containsIconButtonInRenderExpr(nestedRender.initializer.expression, seen)
        }
      }
    }
    if (ts.isIdentifier(unwrapped) && !seen.has(unwrapped.text)) {
      seen.add(unwrapped.text)
      const resolved = findConstInit(unwrapped.text, unwrapped)
      if (resolved) return containsIconButtonInRenderExpr(resolved.init, seen)
    }
    if (ts.isConditionalExpression(unwrapped)) {
      return containsIconButtonInRenderExpr(unwrapped.whenTrue, seen)
        || containsIconButtonInRenderExpr(unwrapped.whenFalse, seen)
    }
    return false
  }

  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      if (COMPOSITE_TRIGGER_RE.test(tag)) {
        const renderAttr = getJsxAttribute(node.attributes, "render")
        if (renderAttr?.initializer && ts.isJsxExpression(renderAttr.initializer) && renderAttr.initializer.expression) {
          if (containsIconButtonInRenderExpr(renderAttr.initializer.expression)) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
            violations.push(`${fileLabel}:${line} <${tag} render={<IconButton ... />} />`)
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

interface TablistAuditResult {
  hasRawTablist: boolean
  hasRawTabpanel: boolean
  violations: string[]
}

function auditTablistPairing(sf: ts.SourceFile, fileLabel: string): TablistAuditResult {
  let hasRawTablist = false
  let hasRawTabpanel = false
  let hasTabsListComponent = false
  const tabs: Array<{ line: number; hasAriaControls: boolean }> = []
  const panels: Array<{ line: number; hasId: boolean; hasAriaLabelledBy: boolean }> = []
  let hasAnyAriaControlsOnTab = false

  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      const role = staticStringAttr(getJsxAttribute(node.attributes, "role"))
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
      const hasAriaControls = Boolean(getJsxAttribute(node.attributes, "aria-controls"))

      if (tag === "TabsList") hasTabsListComponent = true
      if (tag === "TabsTrigger" && hasAriaControls) hasAnyAriaControlsOnTab = true

      if (role === "tablist") hasRawTablist = true
      if (role === "tab") {
        tabs.push({ line, hasAriaControls })
        if (hasAriaControls) hasAnyAriaControlsOnTab = true
      }
      if (role === "tabpanel") {
        hasRawTabpanel = true
        panels.push({
          line,
          hasId: Boolean(getJsxAttribute(node.attributes, "id")),
          hasAriaLabelledBy: Boolean(getJsxAttribute(node.attributes, "aria-labelledby")),
        })
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  const violations: string[] = []

  if (hasRawTablist) {
    if (tabs.length === 0) {
      violations.push(`${fileLabel}: role="tablist" has no matching role="tab" elements`)
    }
    for (const tab of tabs) {
      if (!tab.hasAriaControls) {
        violations.push(`${fileLabel}:${tab.line}: role="tab" inside raw role="tablist" is missing aria-controls`)
      }
    }
    if (panels.length === 0) {
      violations.push(`${fileLabel}: role="tablist" is missing a paired role="tabpanel"`)
    }
  }

  if (hasRawTabpanel) {
    for (const panel of panels) {
      if (!panel.hasId) {
        violations.push(`${fileLabel}:${panel.line}: role="tabpanel" is missing id`)
      }
      if (!panel.hasAriaLabelledBy) {
        violations.push(`${fileLabel}:${panel.line}: role="tabpanel" is missing aria-labelledby`)
      }
    }
    if (!hasRawTablist && !hasTabsListComponent) {
      violations.push(`${fileLabel}: role="tabpanel" has no paired role="tablist" or <TabsList>`)
    }
    if (!hasAnyAriaControlsOnTab) {
      violations.push(`${fileLabel}: role="tabpanel" has no paired tab with aria-controls`)
    }
  }

  return { hasRawTablist, hasRawTabpanel, violations }
}

describe("a11y and mobile touch-target contracts", () => {
  it("expands every Button icon* variant to >= 44x44px mobile hit target on BOTH axes without inset-x-0 conflict", () => {
    const { base, sizes } = parseButtonVariantClasses(parseTs("components/ui/button.tsx"))
    expect(base).toContain("max-sm:after:absolute")
    expect(base).not.toContain("max-sm:after:inset-x-0")

    for (const sizeKey of ICON_BUTTON_SIZES) {
      const classes = sizes[sizeKey]
      expect(classes, `missing buttonVariants size "${sizeKey}"`).toBeDefined()
      const hitBox = computeMobileIconHitBox(base, classes!)
      expect(hitBox.conflictingInsetX0, `size="${sizeKey}" must not carry max-sm:after:inset-x-0`).toBe(false)
      expect(hitBox.widthPx, `size="${sizeKey}" mobile hit width must be >= 44px`).toBeGreaterThanOrEqual(MIN_MOBILE_TOUCH_TARGET_PX)
      expect(hitBox.heightPx, `size="${sizeKey}" mobile hit height must be >= 44px`).toBeGreaterThanOrEqual(MIN_MOBILE_TOUCH_TARGET_PX)
    }
  })

  it("rejects synthetic Button icon variants that only expand vertically", () => {
    const verticalOnly = computeMobileIconHitBox(
      "relative max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:content-['']",
      "size-8 max-sm:after:-inset-y-1.5",
    )
    expect(verticalOnly.heightPx).toBe(44)
    expect(verticalOnly.widthPx).toBe(32)
    expect(verticalOnly.widthPx).toBeLessThan(MIN_MOBILE_TOUCH_TARGET_PX)
  })

  it("forbids <PopoverTrigger render={<IconButton ... />} /> and all composite trigger double-trigger nesting across src/web/src", () => {
    const violations: string[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      violations.push(...findIconButtonTriggerViolations(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches direct, aliased, const-ref, and nested IconButton trigger violations in synthetic fixtures", () => {
    const broken = parseTsFixture(`
      import { IconButton as TipBtn } from "@/components/ui/icon-button"
      export function Broken() {
        const localTrigger = <TipBtn tooltip="Add" />
        return (
          <>
            <PopoverTrigger render={<TipBtn tooltip="Direct" />} />
            <PopoverTrigger render={localTrigger} />
            <PopoverTrigger render={<TooltipTrigger render={<TipBtn tooltip="Nested" />} />} />
            <PopoverTrigger render={<TooltipTrigger render={<Button size="icon" aria-label="Safe" />} />} />
          </>
        )
      }
    `, "broken-trigger.tsx")
    expect(findIconButtonTriggerViolations(broken, "broken-trigger.tsx")).toHaveLength(3)
  })

  it("enforces role=tablist <-> role=tabpanel and aria-controls pairing across src/web/src", () => {
    const pairedFiles: string[] = []
    const violations: string[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      const result = auditTablistPairing(parseTs(fileRel), fileRel)
      if (result.hasRawTablist || result.hasRawTabpanel) pairedFiles.push(fileRel)
      violations.push(...result.violations)
    }

    expect(pairedFiles).toEqual(
      expect.arrayContaining([
        "components/community/schedule/schedule-week-view.tsx",
        "components/community/shell/desktop-tabs/desktop-chat-pane.tsx",
        "components/home/landing-feature-gallery.tsx",
      ]),
    )
    expect(violations).toEqual([])
  })

  it("rejects synthetic raw role=tablist missing aria-controls or role=tabpanel", () => {
    const broken = parseTsFixture(`
      export function BrokenTabs() {
        return (
          <div role="tablist" aria-label="Days">
            <button type="button" role="tab" aria-selected={true}>Mon</button>
          </div>
        )
      }
    `, "broken-tabs.tsx")
    const brokenResult = auditTablistPairing(broken, "broken-tabs.tsx")
    expect(brokenResult.violations.some((v) => v.includes("aria-controls"))).toBe(true)
    expect(brokenResult.violations.some((v) => v.includes('role="tabpanel"'))).toBe(true)

    const valid = parseTsFixture(`
      export function ValidTabs() {
        return (
          <>
            <div role="tablist" aria-label="Days">
              <button type="button" role="tab" id="tab-1" aria-controls="panel-1" aria-selected={true}>Mon</button>
            </div>
            <div id="panel-1" role="tabpanel" aria-labelledby="tab-1">Content</div>
          </>
        )
      }
    `, "valid-tabs.tsx")
    expect(auditTablistPairing(valid, "valid-tabs.tsx").violations).toEqual([])
  })
})
