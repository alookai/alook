import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  collectReturnExprs,
  findConstInit,
  parseTs,
  parseTsFixture,
  SRC_ROOT,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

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

/**
 * Computes mobile ::after hit-box dimensions using CSS padding-box geometry:
 * `position: absolute` inset resolves against the padding box (`borderBox - 2 * borderPx`).
 */
function computeMobileIconHitBox(
  baseClasses: string,
  variantClasses: string,
  options?: { hasDynamicTouchRule?: boolean; overrideVisualPx?: number },
): { widthPx: number; heightPx: number; protrusionXPx: number; conflictingInsetX0: boolean } {
  const tokens = `${baseClasses} ${variantClasses}`.split(/\s+/).filter(Boolean)
  const hasPseudoHost = tokens.includes("relative")
    && tokens.includes("max-sm:after:absolute")
    && tokens.includes("max-sm:after:content-['']")
  const borderPx = tokens.includes("border") ? 1 : 0
  let visualWidthPx = options?.overrideVisualPx ?? 0
  let visualHeightPx = options?.overrideVisualPx ?? 0
  const conflictingInsetX0 = tokens.includes("max-sm:after:inset-x-0")

  if (!options?.overrideVisualPx) {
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
    }
  }

  const paddingWidthPx = Math.max(0, visualWidthPx - borderPx * 2)
  const paddingHeightPx = Math.max(0, visualHeightPx - borderPx * 2)

  if (hasPseudoHost && options?.hasDynamicTouchRule && tokens.includes("alook-icon-touch")) {
    const insetX = conflictingInsetX0 ? 0 : Math.min(0, (paddingWidthPx - MIN_MOBILE_TOUCH_TARGET_PX) / 2)
    const insetY = Math.min(0, (paddingHeightPx - MIN_MOBILE_TOUCH_TARGET_PX) / 2)
    const widthPx = paddingWidthPx - insetX * 2
    const heightPx = paddingHeightPx - insetY * 2
    const protrusionXPx = Math.max(0, -insetX - borderPx)
    return { widthPx, heightPx, protrusionXPx, conflictingInsetX0 }
  }

  let insetXPx = 0
  let insetYPx = 0
  if (hasPseudoHost) {
    for (const token of tokens) {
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
  }

  const effectiveInsetX = conflictingInsetX0 ? 0 : insetXPx
  const widthPx = effectiveInsetX > 0 ? paddingWidthPx + effectiveInsetX * 2 : visualWidthPx
  const heightPx = insetYPx > 0 ? paddingHeightPx + insetYPx * 2 : visualHeightPx
  const protrusionXPx = Math.max(0, effectiveInsetX - borderPx)
  return { widthPx, heightPx, protrusionXPx, conflictingInsetX0 }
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
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      return collectReturnExprs(unwrapped.body).some((ret) => containsIconButtonInRenderExpr(ret, seen))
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
  it("expands every Button icon* variant to true >= 44x44px padding-box mobile hit target without inset-x-0 conflict or size-11 double expansion", () => {
    const { base, sizes } = parseButtonVariantClasses(parseTs("components/ui/button.tsx"))
    const globalsCss = readFileSync(path.join(SRC_ROOT, "app/globals.css"), "utf8")
    const hasDynamicTouchRule =
      /@media\s*\(width\s*<\s*40rem\)/.test(globalsCss)
      && /\.alook-icon-touch::after\s*\{\s*inset:\s*min\(0px,\s*calc\(\(100%\s*-\s*44px\)\s*\/\s*2\)\);/.test(globalsCss)
      && /\[data-slot="button-group"\]\s+\.alook-icon-touch::after\s*\{\s*inset-inline:\s*0;/.test(globalsCss)

    expect(base).toContain("max-sm:after:absolute")
    expect(base).not.toContain("max-sm:after:inset-x-0")
    expect(hasDynamicTouchRule).toBe(true)

    for (const sizeKey of ICON_BUTTON_SIZES) {
      const classes = sizes[sizeKey]
      expect(classes, `missing buttonVariants size "${sizeKey}"`).toBeDefined()
      const hitBox = computeMobileIconHitBox(base, classes!, { hasDynamicTouchRule })
      expect(hitBox.conflictingInsetX0, `size="${sizeKey}" must not carry max-sm:after:inset-x-0`).toBe(false)
      expect(hitBox.widthPx, `size="${sizeKey}" mobile hit width must be >= 44px`).toBeGreaterThanOrEqual(MIN_MOBILE_TOUCH_TARGET_PX)
      expect(hitBox.heightPx, `size="${sizeKey}" mobile hit height must be >= 44px`).toBeGreaterThanOrEqual(MIN_MOBILE_TOUCH_TARGET_PX)

      // When callers already pass size-11 (44px) on mobile, ::after must NOT double-expand or protrude past border-box
      const sized44 = computeMobileIconHitBox(base, classes!, { hasDynamicTouchRule, overrideVisualPx: 44 })
      expect(sized44.widthPx).toBe(44)
      expect(sized44.heightPx).toBe(44)
      expect(sized44.protrusionXPx).toBe(0)
    }
  })

  it("rejects synthetic Button icon variants that only expand vertically or under-expand due to 1px border padding-box math", () => {
    const verticalOnly = computeMobileIconHitBox(
      "relative border max-sm:after:absolute max-sm:after:inset-x-0 max-sm:after:content-['']",
      "size-8 max-sm:after:-inset-y-1.5",
    )
    expect(verticalOnly.widthPx).toBe(32)
    expect(verticalOnly.heightPx).toBe(42)
    expect(verticalOnly.widthPx).toBeLessThan(MIN_MOBILE_TOUCH_TARGET_PX)
    expect(verticalOnly.heightPx).toBeLessThan(MIN_MOBILE_TOUCH_TARGET_PX)

    const bordered42x42 = computeMobileIconHitBox(
      "relative border max-sm:after:absolute max-sm:after:content-['']",
      "size-8 max-sm:after:-inset-1.5",
    )
    expect(bordered42x42.widthPx).toBe(42)
    expect(bordered42x42.heightPx).toBe(42)
    expect(bordered42x42.widthPx).toBeLessThan(MIN_MOBILE_TOUCH_TARGET_PX)
  })

  it("forbids <PopoverTrigger render={<IconButton ... />} /> and all composite trigger double-trigger nesting across src/web/src", () => {
    const violations: string[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      violations.push(...findIconButtonTriggerViolations(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches direct, aliased, const-ref, nested, and render-function IconButton trigger violations in synthetic fixtures", () => {
    const broken = parseTsFixture(`
      import { IconButton as TipBtn } from "@/components/ui/icon-button"
      export function Broken() {
        const localTrigger = <TipBtn tooltip="Add" />
        return (
          <>
            <PopoverTrigger render={<TipBtn tooltip="Direct" />} />
            <PopoverTrigger render={localTrigger} />
            <PopoverTrigger render={<TooltipTrigger render={<TipBtn tooltip="Nested" />} />} />
            <PopoverTrigger render={(props) => <TipBtn {...props} tooltip="ArrowExpr" />} />
            <DropdownMenuTrigger render={(props) => { return <TipBtn {...props} tooltip="ArrowBlock" /> }} />
            <PopoverTrigger render={<TooltipTrigger render={<Button size="icon" aria-label="Safe" />} />} />
            <PopoverTrigger render={(props) => <Button {...props} size="icon" aria-label="SafeArrow" />} />
          </>
        )
      }
    `, "broken-trigger.tsx")
    expect(findIconButtonTriggerViolations(broken, "broken-trigger.tsx")).toHaveLength(5)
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
