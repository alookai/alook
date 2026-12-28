import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  collectReturnExprs,
  findConstInit,
  getJsxAttribute,
  jsxTagName,
  parseTs,
  parseTsFixture,
  resolveRelativeModule,
  SRC_ROOT,
  staticStringAttr,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

const UI_DIR_PREFIX = "components/ui/"

// Monotonic ratchet of pre-existing business callers passing data-slot= to @/components/ui/* primitives
// that already define their own data-slot. Keep sorted by code point; only shrink (use data-<feature> instead).
const LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES = [
  "components/community/billing/billing-sheet.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/bots/bot-list-skeleton.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/bots/bot-list-view.tsx :: <Tabs data-slot=...>",
  "components/community/bots/bot-pii-skeleton.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/channels/dm/dm-mention-group-dialog.tsx :: <AvatarGroup data-slot=...>",
  "components/community/channels/dm/dm-sidebar.tsx :: <IconButton data-slot=...>",
  "components/community/channels/sidebar/channel-sidebar.tsx :: <Button data-slot=...>",
  "components/community/channels/sidebar/forum-sidebar-thread-row.tsx :: <IconButton data-slot=...>",
  "components/community/home-mobile-header.tsx :: <Skeleton data-slot=...>",
  "components/community/machines/machine-runtime-accounts.tsx :: <Alert data-slot=...>",
  "components/community/machines/machine-runtimes.tsx :: <Alert data-slot=...>",
  "components/community/machines/machine-runtimes.tsx :: <PopoverTrigger data-slot=...>",
  "components/community/machines/pair-machine-sheet.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/messages/composer/composer-view.tsx :: <DropdownMenuContent data-slot=...>",
  "components/community/messages/composer/composer-view.tsx :: <PopoverContent data-slot=...>",
  "components/community/messages/conversation-picker-body.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/people-picker.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/schedule/schedule-skeleton.tsx :: <Skeleton data-slot=...>",
  "components/community/settings/appearance-settings.tsx :: <Card data-slot=...>",
  "components/community/shell/desktop-tabs/desktop-chat-pane.tsx :: <IconButton data-slot=...>",
  "components/community/shell/desktop-tabs/desktop-tab-bar.tsx :: <IconButton data-slot=...>",
  "components/community/shell/inbox/inbox-dock-trigger.tsx :: <IconButton data-slot=...>",
  "components/community/shell/quick-switcher-dialog-content.tsx :: <DialogContent data-slot=...>",
  "components/community/shell/rail/active-sessions-popover-content.tsx :: <IconButton data-slot=...>",
  "components/community/shell/rail/active-sessions-rail-counter.tsx :: <PopoverContent data-slot=...>",
  "components/community/shell/rail/gentle-reminders-rail-alert.tsx :: <PopoverContent data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <ContextMenuTrigger data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <IconButton data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <Separator data-slot=...>",
  "components/community/shell/rail/server-rail.tsx :: <Skeleton data-slot=...>",
  "components/community/social/friends-page-skeleton.tsx :: <Skeleton data-slot=...>",
  "components/community/social/friends-page.tsx :: <Tabs data-slot=...>",
  "components/community/social/invite-dialog.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/tasks/bot-tasks-overview.tsx :: <IconButton data-slot=...>",
] as const

function collectUiDataSlotPrimitives(): Set<string> {
  const names = new Set<string>()
  const hasDataSlotAttr = (node: ts.Node): boolean => {
    let found = false
    const visit = (n: ts.Node): void => {
      if (found) return
      if (ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && n.name.text === "data-slot") found = true
      else ts.forEachChild(n, visit)
    }
    visit(node)
    return found
  }
  for (const fileRel of walkProductionTs(path.join(SRC_ROOT, "components/ui"))) {
    if (!fileRel.endsWith(".tsx")) continue
    const sf = parseTs(fileRel)
    for (const stmt of sf.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text) && hasDataSlotAttr(stmt)) {
        names.add(stmt.name.text)
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name)
            && /^[A-Z]/.test(decl.name.text)
            && decl.initializer
            && hasDataSlotAttr(decl.initializer)
          ) {
            names.add(decl.name.text)
          }
        }
      }
    }
  }
  return names
}

function findUiPrimitiveDataSlotOverrides(
  sf: ts.SourceFile,
  fileRel: string,
  uiPrimitives: ReadonlySet<string>,
): string[] {
  const localToOriginal = new Map<string, string>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const resolved = spec.startsWith("@/components/ui/")
      ? spec.slice(2)
      : resolveRelativeModule(fileRel, spec)
    if (!resolved?.startsWith(UI_DIR_PREFIX)) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const orig = el.propertyName ? el.propertyName.text : el.name.text
        if (uiPrimitives.has(orig)) localToOriginal.set(el.name.text, orig)
      }
    }
  }
  if (localToOriginal.size === 0) return []
  const hits = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      const original = localToOriginal.get(tag)
      if (original && getJsxAttribute(node.attributes, "data-slot")) {
        hits.add(`${fileRel} :: <${original} data-slot=...>`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return [...hits].sort()
}

const TAILWIND_UNIT_PX = 4
const MIN_MOBILE_TOUCH_TARGET_PX = 44
const ICON_BUTTON_SIZES = ["icon", "icon-xs", "icon-sm", "icon-lg"] as const
const COMPOSITE_TRIGGER_RE = /(?:^|\.)(?:PopoverTrigger|DropdownMenuTrigger|DialogTrigger|DialogClose|SheetTrigger|SheetClose|AlertDialogTrigger|TooltipTrigger|ContextMenuTrigger)$/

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

function resolveStaticStringBranches(
  expr: ts.Expression,
  seen = new Set<string>(),
): { values: string[]; exact: boolean } {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return { values: [unwrapped.text], exact: true }
  }
  if (
    unwrapped.kind === ts.SyntaxKind.NullKeyword
    || unwrapped.kind === ts.SyntaxKind.FalseKeyword
    || unwrapped.kind === ts.SyntaxKind.TrueKeyword
    || (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined")
  ) {
    return { values: [""], exact: true }
  }
  if (ts.isConditionalExpression(unwrapped)) {
    const t = resolveStaticStringBranches(unwrapped.whenTrue, new Set(seen))
    const f = resolveStaticStringBranches(unwrapped.whenFalse, new Set(seen))
    return { values: [...t.values, ...f.values], exact: t.exact && f.exact }
  }
  if (ts.isBinaryExpression(unwrapped)) {
    const op = unwrapped.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const r = resolveStaticStringBranches(unwrapped.right, new Set(seen))
      return { values: ["", ...r.values], exact: r.exact }
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      const l = resolveStaticStringBranches(unwrapped.left, new Set(seen))
      const r = resolveStaticStringBranches(unwrapped.right, new Set(seen))
      return { values: [...l.values, ...r.values], exact: l.exact && r.exact }
    }
  }
  if (ts.isIdentifier(unwrapped) && !seen.has(unwrapped.text)) {
    const nextSeen = new Set(seen)
    nextSeen.add(unwrapped.text)
    const resolved = findConstInit(unwrapped.text, unwrapped)
    if (resolved && !resolved.destructuredProp) {
      return resolveStaticStringBranches(resolved.init, nextSeen)
    }
  }
  return { values: [], exact: false }
}

function findListItemStatusRoleViolations(sf: ts.SourceFile, fileLabel: string): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (jsxTagName(node.tagName) === "li") {
        const roleAttr = getJsxAttribute(node.attributes, "role")
        const roles: string[] = []
        if (roleAttr?.initializer) {
          if (ts.isStringLiteral(roleAttr.initializer)) {
            roles.push(roleAttr.initializer.text)
          } else if (ts.isJsxExpression(roleAttr.initializer) && roleAttr.initializer.expression) {
            roles.push(...resolveStaticStringBranches(roleAttr.initializer.expression).values)
          }
        }
        if (roles.some((r) => r.trim().split(/\s+/).includes("status"))) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
          violations.push(
            `${fileLabel}:${line} <li role="status"> overwrites ARIA listitem semantics; `
              + `place role="status" on an inner element or outer non-<li> wrapper`,
          )
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

const SEMANTIC_RATIO_SEPARATOR_RE = /^(?:\/|of|out of)$/i

function isAriaHiddenTruthy(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr) return false
  if (!attr.initializer) return true
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text === "true"
  if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
    const expr = unwrapTsExpression(attr.initializer.expression)
    if (expr.kind === ts.SyntaxKind.TrueKeyword) return true
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      return expr.text === "true"
    }
  }
  return false
}

function extractStaticOnlyElementTexts(element: ts.JsxElement): string[] | null {
  let variants = [""]
  for (const child of element.children) {
    if (ts.isJsxText(child)) {
      const trimmed = child.text.trim()
      if (trimmed) variants = variants.map((prev) => (prev ? `${prev} ${trimmed}` : trimmed))
      continue
    }
    if (ts.isJsxExpression(child)) {
      if (!child.expression) continue
      const res = resolveStaticStringBranches(child.expression)
      if (!res.exact) return null
      const next: string[] = []
      for (const prev of variants) {
        for (const val of res.values) {
          const trimmed = val.trim()
          next.push(trimmed ? (prev ? `${prev} ${trimmed}` : trimmed) : prev)
        }
      }
      variants = next
      continue
    }
    return null
  }
  return variants.map((v) => v.replace(/\s+/g, " ").trim()).filter(Boolean)
}

function isInsideBreadcrumbNav(node: ts.Node): boolean {
  let current: ts.Node | undefined = node.parent
  while (current) {
    if (ts.isJsxElement(current) && jsxTagName(current.openingElement.tagName) === "nav") {
      const label = staticStringAttr(getJsxAttribute(current.openingElement.attributes, "aria-label"))
      if (label && /breadcrumb/i.test(label)) return true
    }
    current = current.parent
  }
  return false
}

function findAriaHiddenSemanticSeparatorViolations(sf: ts.SourceFile, fileLabel: string): string[] {
  const violations: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) {
      const opening = node.openingElement
      if (isAriaHiddenTruthy(getJsxAttribute(opening.attributes, "aria-hidden"))) {
        const texts = extractStaticOnlyElementTexts(node)
        const offending = texts?.find(
          (text) =>
            SEMANTIC_RATIO_SEPARATOR_RE.test(text)
            && !(text === "/" && isInsideBreadcrumbNav(node)),
        )
        if (offending) {
          const tag = jsxTagName(opening.tagName)
          const line = sf.getLineAndCharacterOfPosition(opening.getStart(sf)).line + 1
          violations.push(
            `${fileLabel}:${line} <${tag} aria-hidden>${offending}</${tag}> hides a semantic `
              + "ratio separator from screen readers",
          )
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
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

  it("forbids <li role=\"status\"> across src/web/src so ARIA listitem semantics stay intact", () => {
    const violations: string[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      violations.push(...findListItemStatusRoleViolations(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches synthetic <li role=\"status\"> regressions (PR #2817) while allowing inner/outer status wrappers", () => {
    const broken = parseTsFixture(`
      const STATUS_ROLE = "status"
      export function BrokenLoadingList({ loading }: { loading: boolean }) {
        return (
          <ul>
            <li role="status">Loading chats</li>
            <li role={"status"}>Loading more</li>
            <li role={loading ? "status" : undefined}>Conditional</li>
            <li role={STATUS_ROLE}>Const role</li>
          </ul>
        )
      }
    `, "broken-li-status.tsx")
    expect(findListItemStatusRoleViolations(broken, "broken-li-status.tsx")).toHaveLength(4)

    const valid = parseTsFixture(`
      export function ValidLoadingList({ loading }: { loading: boolean }) {
        return (
          <div>
            {loading && <span role="status" className="sr-only">Loading chats</span>}
            <ul aria-busy={loading || undefined}>
              <li aria-hidden="true">Skeleton row</li>
              <li><span role="status">Row status</span></li>
            </ul>
          </div>
        )
      }
    `, "valid-li-status.tsx")
    expect(findListItemStatusRoleViolations(valid, "valid-li-status.tsx")).toEqual([])
  })

  it("forbids aria-hidden on semantic ratio separators (/, of, out of) across src/web/src", () => {
    const violations: string[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx")) continue
      violations.push(...findAriaHiddenSemanticSeparatorViolations(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches synthetic aria-hidden ratio separators (PR #2846) while allowing dots, icons, and breadcrumbs", () => {
    const broken = parseTsFixture(`
      const RATIO_SEP = "/"
      export function BrokenContextRatio({ compact }: { compact: boolean }) {
        return (
          <div>
            <span>42.5K</span>
            <span aria-hidden>/</span>
            <span>272K</span>
            <span aria-hidden="true">{" / "}</span>
            <span aria-hidden={true}>of</span>
            <span aria-hidden={"true"}>out of</span>
            <span aria-hidden="true">{compact ? "/" : "of"}</span>
            <span aria-hidden="true">{compact ? "/" : "·"}</span>
            <span aria-hidden="true">{RATIO_SEP}</span>
            <span aria-hidden="true">{compact ? RATIO_SEP : RATIO_SEP}</span>
            <span aria-hidden="true">{compact ? "/" : false}</span>
          </div>
        )
      }
    `, "broken-separator.tsx")
    expect(
      findAriaHiddenSemanticSeparatorViolations(broken, "broken-separator.tsx"),
    ).toHaveLength(9)

    const valid = parseTsFixture(`
      export function ValidSeparators({ current, total }: { current: number; total: number }) {
        return (
          <div>
            <span>42.5K</span>
            <span className="opacity-50">/</span>
            <span>272K</span>
            <span aria-hidden>·</span>
            <span aria-hidden="true">•</span>
            <span aria-hidden="true">|</span>
            <span aria-hidden="true">→</span>
            <span aria-hidden="true"><svg /></span>
            <span aria-hidden="true">{current}/{total}</span>
            <span aria-hidden={false}>/</span>
            <nav aria-label="Breadcrumb">
              <a href="/tools">All tools</a>
              <span aria-hidden="true">/</span>
              <span aria-current="page">JSON</span>
            </nav>
          </div>
        )
      }
    `, "valid-separator.tsx")
    expect(
      findAriaHiddenSemanticSeparatorViolations(valid, "valid-separator.tsx"),
    ).toEqual([])
  })

  it("forbids business callers from overriding data-slot on @/components/ui/* primitives (PR #2873 / #2956)", () => {
    const uiPrimitives = collectUiDataSlotPrimitives()
    expect(uiPrimitives.has("Button")).toBe(true)
    expect(uiPrimitives.has("IconButton")).toBe(true)
    expect(uiPrimitives.has("SheetContent")).toBe(true)

    const actual = new Set<string>()
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx") || fileRel.startsWith(UI_DIR_PREFIX)) continue
      for (const hit of findUiPrimitiveDataSlotOverrides(parseTs(fileRel), fileRel, uiPrimitives)) {
        actual.add(hit)
      }
    }

    const sortedLegacy = [...LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES].sort()
    expect([...LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES]).toEqual(sortedLegacy)
    const legacySet = new Set<string>(LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES)
    const newViolations = [...actual].filter((entry) => !legacySet.has(entry)).sort()
    const staleLegacy = LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES.filter((entry) => !actual.has(entry))
    expect(
      newViolations,
      "Do not pass data-slot= to @/components/ui/* primitives (overwrites built-in slot); use data-<feature> instead",
    ).toEqual([])
    expect(
      staleLegacy,
      "Legacy UI primitive data-slot override(s) were fixed — shrink LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES",
    ).toEqual([])

    const syntheticBad = parseTsFixture(`
      import { Button, Button as ActionBtn } from "@/components/ui/button"
      import { SheetContent } from "@/components/ui/sheet"
      export function Broken() {
        return (
          <SheetContent data-slot="custom-sheet">
            <Button data-slot="foo">Click</Button>
            <ActionBtn data-slot="bar">Save</ActionBtn>
          </SheetContent>
        )
      }
    `, "broken-slot.tsx")
    expect(findUiPrimitiveDataSlotOverrides(syntheticBad, "broken-slot.tsx", uiPrimitives)).toEqual([
      "broken-slot.tsx :: <Button data-slot=...>",
      "broken-slot.tsx :: <SheetContent data-slot=...>",
    ])

    const syntheticGood = parseTsFixture(`
      import { Button } from "@/components/ui/button"
      import { SheetContent } from "@/components/ui/sheet"
      export function Safe() {
        return (
          <SheetContent data-feature-sheet="">
            <div data-slot="custom-wrapper">
              <Button data-annotate-toggle="">Click</Button>
            </div>
          </SheetContent>
        )
      }
    `, "safe-slot.tsx")
    expect(findUiPrimitiveDataSlotOverrides(syntheticGood, "safe-slot.tsx", uiPrimitives)).toEqual([])
  })
})
