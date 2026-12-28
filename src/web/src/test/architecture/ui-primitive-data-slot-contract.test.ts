import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  getJsxAttribute,
  jsxTagName,
  parseTs,
  parseTsFixture,
  resolveRelativeModule,
  SRC_ROOT,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

const UI_DIR_PREFIX = "components/ui/"
const BLOG_SRC_ROOT = path.resolve(SRC_ROOT, "../blog/src")

// Monotonic ratchet of pre-existing business callers passing data-slot= to @/components/ui/* primitives
// (or forwarding wrappers) that already define their own data-slot. Keep sorted by code point; only shrink.
const LEGACY_UI_PRIMITIVE_DATA_SLOT_OVERRIDES = [
  "components/community/billing/billing-sheet.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/bots/bot-list-skeleton.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/bots/bot-list-view.tsx :: <Tabs data-slot=...>",
  "components/community/bots/bot-pii-skeleton.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/channels/dm/dm-mention-group-dialog.tsx :: <AvatarGroup data-slot=...>",
  "components/community/channels/dm/dm-sidebar.tsx :: <IconButton data-slot=...>",
  "components/community/channels/dm/dm-sidebar.tsx :: <ScrollAreaViewport data-slot=...>",
  "components/community/channels/sidebar/channel-sidebar.tsx :: <Button data-slot=...>",
  "components/community/channels/sidebar/forum-sidebar-thread-row.tsx :: <IconButton data-slot=...>",
  "components/community/home-mobile-header.tsx :: <Skeleton data-slot=...>",
  "components/community/machines/machine-runtime-accounts.tsx :: <Alert data-slot=...>",
  "components/community/machines/machine-runtimes.tsx :: <Alert data-slot=...>",
  "components/community/machines/machine-runtimes.tsx :: <PopoverTrigger data-slot=...>",
  "components/community/machines/pair-machine-sheet.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/messages/composer/composer-view.tsx :: <DropdownMenuContent data-slot=...>",
  "components/community/messages/composer/composer-view.tsx :: <PopoverContent data-slot=...>",
  "components/community/messages/conversation-picker-body.tsx :: <ScrollArea data-slot=...>",
  "components/community/messages/conversation-picker-body.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/people-picker.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/schedule/schedule-skeleton.tsx :: <Skeleton data-slot=...>",
  "components/community/settings/appearance-settings.tsx :: <Card data-slot=...>",
  "components/community/shell/desktop-tabs/desktop-chat-pane.tsx :: <IconButton data-slot=...>",
  "components/community/shell/desktop-tabs/desktop-tab-bar.tsx :: <IconButton data-slot=...>",
  "components/community/shell/desktop-tabs/desktop-tab-item.tsx :: <TooltipTrigger data-slot=...>",
  "components/community/shell/inbox/inbox-dock-trigger.tsx :: <IconButton data-slot=...>",
  "components/community/shell/inbox/inbox-unread-indicator.tsx :: <ScrollAreaRoot data-slot=...>",
  "components/community/shell/quick-switcher-dialog-content.tsx :: <DialogContent data-slot=...>",
  "components/community/shell/rail/active-sessions-popover-content.tsx :: <IconButton data-slot=...>",
  "components/community/shell/rail/active-sessions-popover-content.tsx :: <ScrollAreaViewport data-slot=...>",
  "components/community/shell/rail/active-sessions-rail-counter.tsx :: <PopoverContent data-slot=...>",
  "components/community/shell/rail/embedded-server-rail-shell.tsx :: <ScrollAreaRoot data-slot=...>",
  "components/community/shell/rail/gentle-reminders-rail-alert.tsx :: <PopoverContent data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <ContextMenuTrigger data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <IconButton data-slot=...>",
  "components/community/shell/rail/rail-status-dock.tsx :: <Separator data-slot=...>",
  "components/community/shell/rail/server-rail.tsx :: <ScrollAreaRoot data-slot=...>",
  "components/community/shell/rail/server-rail.tsx :: <Skeleton data-slot=...>",
  "components/community/social/friends-page-skeleton.tsx :: <Skeleton data-slot=...>",
  "components/community/social/friends-page.tsx :: <Tabs data-slot=...>",
  "components/community/social/invite-dialog.tsx :: <SkeletonGroup data-slot=...>",
  "components/community/tasks/bot-tasks-overview.tsx :: <IconButton data-slot=...>",
  "components/community/tasks/bot-tasks-overview.tsx :: <ScrollAreaViewport data-slot=...>",
] as const

function topLevelComponentDecls(sf: ts.SourceFile, exportedOnly = false): Array<{ name: string; node: ts.Node }> {
  const decls: Array<{ name: string; node: ts.Node }> = []
  for (const stmt of sf.statements) {
    if (exportedOnly) {
      const isExported = Boolean(
        ts.canHaveModifiers(stmt) && ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
      )
      if (!isExported) continue
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name && /^[A-Z]/.test(stmt.name.text)) {
      decls.push({ name: stmt.name.text, node: stmt })
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && /^[A-Z]/.test(decl.name.text) && decl.initializer) {
          decls.push({ name: decl.name.text, node: decl.initializer })
        }
      }
    }
  }
  return decls
}

function isUseRenderStateSlot(node: ts.Node): boolean {
  if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== "useRender") {
    return false
  }
  const arg = node.arguments[0] ? unwrapTsExpression(node.arguments[0]) : null
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false
  for (const prop of arg.properties) {
    if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) || prop.name.text !== "state") continue
    const stateObj = unwrapTsExpression(prop.initializer)
    if (!ts.isObjectLiteralExpression(stateObj)) continue
    for (const sp of stateObj.properties) {
      if (
        (ts.isPropertyAssignment(sp) || ts.isShorthandPropertyAssignment(sp))
        && ts.isIdentifier(sp.name)
        && sp.name.text === "slot"
      ) {
        return true
      }
    }
  }
  return false
}

function hasDataSlotAttr(node: ts.Node): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && n.name.text === "data-slot") {
      found = true
    } else if (ts.isPropertyAssignment(n) && ts.isStringLiteral(n.name) && n.name.text === "data-slot") {
      found = true
    } else if (isUseRenderStateSlot(n)) {
      found = true
    } else {
      ts.forEachChild(n, visit)
    }
  }
  visit(node)
  return found
}

function rendersMatchingJsx(
  node: ts.Node,
  localNames: ReadonlySet<string>,
  nsNames?: ReadonlySet<string>,
  nsMembers?: ReadonlySet<string>,
  requireSpread = false,
): boolean {
  let found = false
  const visit = (n: ts.Node): void => {
    if (found) return
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = jsxTagName(n.tagName)
      const dot = tag.indexOf(".")
      const matches = localNames.has(tag)
        || Boolean(dot > 0 && nsNames?.has(tag.slice(0, dot)) && nsMembers?.has(tag.slice(dot + 1)))
      if (matches && (!requireSpread || n.attributes.properties.some((p) => ts.isJsxSpreadAttribute(p)))) {
        found = true
        return
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

function collectUiDataSlotPrimitives(): Set<string> {
  const names = new Set<string>()
  const uiFiles = walkProductionTs(path.join(SRC_ROOT, "components/ui")).filter((f) => f.endsWith(".tsx"))
  const parsedFiles = uiFiles.map((fileRel) => {
    const sf = parseTs(fileRel)
    return { fileRel, sf, decls: topLevelComponentDecls(sf) }
  })
  const fileSlotsByFile = new Map<string, Set<string>>()

  for (const { fileRel, decls } of parsedFiles) {
    const fileSlots = new Set<string>()
    for (const { name, node } of decls) {
      if (hasDataSlotAttr(node)) fileSlots.add(name)
    }
    // Same-file wrapper propagation (e.g., ScrollArea rendering ScrollAreaRoot).
    for (const { name, node } of decls) {
      if (!fileSlots.has(name) && rendersMatchingJsx(node, fileSlots)) fileSlots.add(name)
    }
    fileSlotsByFile.set(fileRel, fileSlots)
    for (const name of fileSlots) names.add(name)
  }

  // Intra-components/ui/ cross-file propagation (e.g., AutoResizeTextarea wrapping Textarea).
  let changed = true
  while (changed) {
    changed = false
    for (const { fileRel, sf, decls } of parsedFiles) {
      const fileSlots = fileSlotsByFile.get(fileRel)!
      const importedSlots = new Set<string>(fileSlots)
      const nsNames = new Set<string>()
      for (const stmt of sf.statements) {
        if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
        const target = resolveRelativeModule(fileRel, stmt.moduleSpecifier.text)
        if (!target || !target.startsWith(UI_DIR_PREFIX)) continue
        const targetSlots = fileSlotsByFile.get(target)
        if (!targetSlots || targetSlots.size === 0) continue
        const bindings = stmt.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text
            if (targetSlots.has(orig)) importedSlots.add(el.name.text)
          }
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          nsNames.add(bindings.name.text)
        }
      }
      for (const { name, node } of decls) {
        if (!fileSlots.has(name) && rendersMatchingJsx(node, importedSlots, nsNames, names, true)) {
          fileSlots.add(name)
          names.add(name)
          changed = true
        }
      }
    }
  }

  return names
}

function resolveUiOrWrapperModule(
  fileRel: string,
  spec: string,
  uiPrimitives: ReadonlySet<string>,
  wrapperExports?: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> | null {
  const resolved = fileRel.startsWith("blog/src/") && !spec.startsWith("@/")
    ? null
    : resolveRelativeModule(fileRel, spec)
  if (!resolved) return null
  if (resolved.startsWith(UI_DIR_PREFIX)) return uiPrimitives
  return wrapperExports?.get(resolved) ?? null
}

function collectUiPrimitiveWrapperExports(uiPrimitives: ReadonlySet<string>): Map<string, Set<string>> {
  const wrappers = new Map<string, Set<string>>()
  for (const fileRel of walkProductionTs(SRC_ROOT)) {
    if (!fileRel.endsWith(".tsx") || fileRel.startsWith(UI_DIR_PREFIX)) continue
    const sf = parseTs(fileRel)
    const localNames = new Set<string>()
    const nsNames = new Set<string>()
    const exported = new Set<string>()
    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        if (!resolveUiOrWrapperModule(fileRel, stmt.moduleSpecifier.text, uiPrimitives)) continue
        const bindings = stmt.importClause?.namedBindings
        if (bindings && ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            const orig = el.propertyName ? el.propertyName.text : el.name.text
            if (uiPrimitives.has(orig)) localNames.add(el.name.text)
          }
        } else if (bindings && ts.isNamespaceImport(bindings)) {
          nsNames.add(bindings.name.text)
        }
      } else if (
        ts.isExportDeclaration(stmt)
        && stmt.moduleSpecifier
        && ts.isStringLiteral(stmt.moduleSpecifier)
        && stmt.exportClause
        && ts.isNamedExports(stmt.exportClause)
        && resolveUiOrWrapperModule(fileRel, stmt.moduleSpecifier.text, uiPrimitives)
      ) {
        for (const el of stmt.exportClause.elements) {
          const orig = el.propertyName ? el.propertyName.text : el.name.text
          if (uiPrimitives.has(orig)) exported.add(el.name.text)
        }
      }
    }
    if (localNames.size > 0 || nsNames.size > 0) {
      for (const { name, node } of topLevelComponentDecls(sf, true)) {
        if (rendersMatchingJsx(node, localNames, nsNames, uiPrimitives, true)) exported.add(name)
      }
    }
    if (exported.size > 0) wrappers.set(fileRel, exported)
  }
  return wrappers
}

function findUiPrimitiveDataSlotOverrides(
  sf: ts.SourceFile,
  fileRel: string,
  uiPrimitives: ReadonlySet<string>,
  wrapperExports?: ReadonlyMap<string, ReadonlySet<string>>,
): string[] {
  const localToOriginal = new Map<string, string>()
  const nsToAllowed = new Map<string, ReadonlySet<string>>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const allowed = resolveUiOrWrapperModule(fileRel, stmt.moduleSpecifier.text, uiPrimitives, wrapperExports)
    if (!allowed) continue
    const bindings = stmt.importClause?.namedBindings
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const orig = el.propertyName ? el.propertyName.text : el.name.text
        if (allowed.has(orig)) localToOriginal.set(el.name.text, orig)
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      nsToAllowed.set(bindings.name.text, allowed)
    }
  }
  if (localToOriginal.size === 0 && nsToAllowed.size === 0) return []
  const hits = new Set<string>()
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      let original = localToOriginal.get(tag)
      if (!original) {
        const dot = tag.indexOf(".")
        if (dot > 0) {
          const ns = tag.slice(0, dot)
          const member = tag.slice(dot + 1)
          if (nsToAllowed.get(ns)?.has(member)) original = member
        }
      }
      if (original && getJsxAttribute(node.attributes, "data-slot")) {
        hits.add(`${fileRel} :: <${original} data-slot=...>`)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return [...hits].sort()
}

describe("UI primitive data-slot ownership contract", () => {
  it("forbids business callers from overriding data-slot on @/components/ui/* primitives (PR #2873 / #2956)", () => {
    const uiPrimitives = collectUiDataSlotPrimitives()
    expect(uiPrimitives.has("Button")).toBe(true)
    expect(uiPrimitives.has("IconButton")).toBe(true)
    expect(uiPrimitives.has("SheetContent")).toBe(true)
    expect(uiPrimitives.has("Badge")).toBe(true)
    expect(uiPrimitives.has("ScrollArea")).toBe(true)
    expect(uiPrimitives.has("ScrollAreaViewport")).toBe(true)
    expect(uiPrimitives.has("TooltipTrigger")).toBe(true)

    const wrapperExports = collectUiPrimitiveWrapperExports(uiPrimitives)
    expect(wrapperExports.get("components/community/shell/desktop-tabs/desktop-pane-sheet.tsx")?.has("SheetContent"))
      .toBe(true)

    const actual = new Set<string>()
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!fileRel.endsWith(".tsx") || fileRel.startsWith(UI_DIR_PREFIX)) continue
      for (const hit of findUiPrimitiveDataSlotOverrides(parseTs(fileRel), fileRel, uiPrimitives, wrapperExports)) {
        actual.add(hit)
      }
    }
    for (const blogRel of walkProductionTs(BLOG_SRC_ROOT, [], BLOG_SRC_ROOT)) {
      if (!blogRel.endsWith(".tsx")) continue
      const fullPath = path.join(BLOG_SRC_ROOT, blogRel)
      const label = `blog/src/${blogRel}`
      const sf = parseTsFixture(readFileSync(fullPath, "utf8"), fullPath)
      for (const hit of findUiPrimitiveDataSlotOverrides(sf, label, uiPrimitives, wrapperExports)) {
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

    // Synthetic negative tests covering Badge (useRender state.slot), ScrollArea/Viewport (object prop +
    // same-file wrapper), TooltipTrigger, and namespace imports.
    const syntheticBad = parseTsFixture(`
      import { Button, Button as ActionBtn } from "@/components/ui/button"
      import { Badge } from "@/components/ui/badge"
      import { ScrollArea, ScrollAreaViewport } from "@/components/ui/scroll-area"
      import { TooltipTrigger } from "@/components/ui/tooltip"
      import * as SheetUI from "@/components/ui/sheet"
      export function Broken() {
        return (
          <SheetUI.SheetContent data-slot="ns-sheet">
            <Badge data-slot="b">Tag</Badge>
            <ScrollArea data-slot="sa"><ScrollAreaViewport data-slot="vp" /></ScrollArea>
            <TooltipTrigger data-slot="tt" />
            <Button data-slot="foo">Click</Button>
            <ActionBtn data-slot="bar">Save</ActionBtn>
          </SheetUI.SheetContent>
        )
      }
    `, "broken-slot.tsx")
    expect(findUiPrimitiveDataSlotOverrides(syntheticBad, "broken-slot.tsx", uiPrimitives, wrapperExports)).toEqual([
      "broken-slot.tsx :: <Badge data-slot=...>",
      "broken-slot.tsx :: <Button data-slot=...>",
      "broken-slot.tsx :: <ScrollArea data-slot=...>",
      "broken-slot.tsx :: <ScrollAreaViewport data-slot=...>",
      "broken-slot.tsx :: <SheetContent data-slot=...>",
      "broken-slot.tsx :: <TooltipTrigger data-slot=...>",
    ])

    // Standalone forwarding-wrapper negative fixture (NOT co-located with @/components/ui/sheet) so Set dedup
    // cannot mask wrapper resolution failures.
    const brokenWrapper = parseTsFixture(`
      import { SheetContent as PaneSheet } from "@/components/community/shell/desktop-tabs/desktop-pane-sheet"
      export function BrokenWrapper() {
        return <PaneSheet data-slot="wrapped-sheet">Body</PaneSheet>
      }
    `, "broken-wrapper.tsx")
    expect(
      findUiPrimitiveDataSlotOverrides(brokenWrapper, "broken-wrapper.tsx", uiPrimitives, wrapperExports),
    ).toEqual(["broken-wrapper.tsx :: <SheetContent data-slot=...>"])

    const syntheticGood = parseTsFixture(`
      import { Button } from "@/components/ui/button"
      import * as SheetUI from "@/components/ui/sheet"
      export function Safe() {
        return (
          <SheetUI.SheetContent data-feature-sheet="">
            <div data-slot="custom-wrapper">
              <Button data-annotate-toggle="">Click</Button>
            </div>
          </SheetUI.SheetContent>
        )
      }
    `, "safe-slot.tsx")
    expect(findUiPrimitiveDataSlotOverrides(syntheticGood, "safe-slot.tsx", uiPrimitives, wrapperExports)).toEqual([])
  })
})
