import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, unwrapTsExpression } from "./ts-scan-utils"

interface OverlayLayerSpec {
  file: string
  functionName: string
  jsxTag: string
  expectedZ: number
  expectedShellZ?: number
  label: string
}

const OVERLAY_SPECS: readonly OverlayLayerSpec[] = [
  {
    file: "components/community/shell/desktop-tabs/desktop-tab-bar.tsx",
    functionName: "DesktopTabBar",
    jsxTag: "header",
    expectedZ: 40,
    label: "desktop tab bar",
  },
  {
    file: "components/ui/dialog.tsx",
    functionName: "DialogOverlay",
    jsxTag: "SwipeBackdrop",
    expectedZ: 50,
    label: "dialog overlay",
  },
  {
    file: "components/ui/dialog.tsx",
    functionName: "DialogContent",
    jsxTag: "SwipeViewport",
    expectedZ: 50,
    label: "dialog viewport",
  },
  {
    file: "components/ui/alert-dialog.tsx",
    functionName: "AlertDialogOverlay",
    jsxTag: "SwipeBackdrop",
    expectedZ: 50,
    label: "alert-dialog overlay",
  },
  {
    file: "components/ui/alert-dialog.tsx",
    functionName: "AlertDialogContent",
    jsxTag: "SwipeViewport",
    expectedZ: 50,
    label: "alert-dialog viewport",
  },
  {
    file: "components/ui/sheet.tsx",
    functionName: "SheetOverlay",
    jsxTag: "SwipeBackdrop",
    expectedZ: 50,
    label: "sheet overlay",
  },
  {
    file: "components/ui/sheet.tsx",
    functionName: "SheetContent",
    jsxTag: "SwipeViewport",
    expectedZ: 50,
    label: "sheet viewport",
  },
  {
    file: "components/ui/popover.tsx",
    functionName: "PopoverPositioner",
    jsxTag: "PopoverPrimitive.Positioner",
    expectedZ: 60,
    expectedShellZ: 45,
    label: "popover positioner",
  },
  {
    file: "components/ui/popover.tsx",
    functionName: "PopoverContent",
    jsxTag: "PopoverSafeAreaPositioner",
    expectedZ: 60,
    expectedShellZ: 45,
    label: "popover content positioner",
  },
  {
    file: "components/ui/dropdown-menu.tsx",
    functionName: "DropdownMenuContent",
    jsxTag: "DropdownMenuSafeAreaPositioner",
    expectedZ: 70,
    label: "dropdown-menu positioner",
  },
  {
    file: "components/ui/select.tsx",
    functionName: "SelectContent",
    jsxTag: "SelectSafeAreaPositioner",
    expectedZ: 70,
    label: "select positioner",
  },
  {
    file: "components/ui/context-menu.tsx",
    functionName: "ContextMenuContent",
    jsxTag: "ContextMenuPrimitive.Backdrop",
    expectedZ: 70,
    label: "context-menu backdrop",
  },
  {
    file: "components/ui/context-menu.tsx",
    functionName: "ContextMenuContent",
    jsxTag: "ContextMenuSafeAreaPositioner",
    expectedZ: 70,
    label: "context-menu positioner",
  },
  {
    file: "components/ui/tooltip.tsx",
    functionName: "TooltipContent",
    jsxTag: "TooltipSafeAreaPositioner",
    expectedZ: 80,
    label: "tooltip positioner",
  },
]

interface ExtractedOverlayZIndex {
  defaultZ: number
  shellZ?: number
}

function collectStringLiterals(node: ts.Node, out: string[] = []): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text)
    return out
  }
  ts.forEachChild(node, (child) => {
    collectStringLiterals(child, out)
  })
  return out
}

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

function extractZIndexFromObjectLiteral(expr: ts.Expression): number | null {
  const unwrapped = unwrapTsExpression(expr)
  if (!ts.isObjectLiteralExpression(unwrapped)) return null
  for (const prop of unwrapped.properties) {
    if (
      ts.isPropertyAssignment(prop)
      && ts.isIdentifier(prop.name)
      && prop.name.text === "zIndex"
    ) {
      const val = unwrapTsExpression(prop.initializer)
      if (ts.isNumericLiteral(val)) return Number(val.text)
    }
  }
  return null
}

function isShellLayerEqualityCheck(expr: ts.Expression): "eq" | "neq" | null {
  const unwrapped = unwrapTsExpression(expr)
  if (!ts.isBinaryExpression(unwrapped)) return null
  const isEq = unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    || unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
  const isNeq = unwrapped.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
    || unwrapped.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken
  if (!isEq && !isNeq) return null
  const left = unwrapTsExpression(unwrapped.left)
  const right = unwrapTsExpression(unwrapped.right)
  const matchesShellLiteral = (ts.isStringLiteral(left) && left.text === "shell")
    || (ts.isStringLiteral(right) && right.text === "shell")
  if (!matchesShellLiteral) return null
  return isEq ? "eq" : "neq"
}

function extractZIndexFromJsx(
  node: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
): ExtractedOverlayZIndex | null {
  const classAttr = getJsxAttribute(node.attributes, "className")
  if (classAttr?.initializer) {
    for (const literal of collectStringLiterals(classAttr.initializer)) {
      for (const token of literal.split(/\s+/)) {
        const match = /^z-(\d+)$/.exec(token)
        if (match) return { defaultZ: Number(match[1]) }
      }
    }
  }
  const styleAttr = getJsxAttribute(node.attributes, "style")
  if (styleAttr?.initializer && ts.isJsxExpression(styleAttr.initializer) && styleAttr.initializer.expression) {
    const expr = unwrapTsExpression(styleAttr.initializer.expression)
    const directZ = extractZIndexFromObjectLiteral(expr)
    if (directZ !== null) return { defaultZ: directZ }
    if (ts.isConditionalExpression(expr)) {
      const checkKind = isShellLayerEqualityCheck(expr.condition)
      if (checkKind) {
        const whenTrueZ = extractZIndexFromObjectLiteral(expr.whenTrue)
        const whenFalseZ = extractZIndexFromObjectLiteral(expr.whenFalse)
        if (whenTrueZ !== null && whenFalseZ !== null) {
          return checkKind === "eq"
            ? { shellZ: whenTrueZ, defaultZ: whenFalseZ }
            : { shellZ: whenFalseZ, defaultZ: whenTrueZ }
        }
      }
    }
  }
  return null
}

function extractOverlayZIndex(
  sf: ts.SourceFile,
  functionName: string,
  jsxTag: string,
): ExtractedOverlayZIndex | null {
  let found: ExtractedOverlayZIndex | null = null
  const walkFunction = (node: ts.Node): void => {
    if (found !== null) return
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && jsxTagName(node.tagName) === jsxTag
    ) {
      found = extractZIndexFromJsx(node)
      return
    }
    ts.forEachChild(node, walkFunction)
  }
  const findFunction = (node: ts.Node): void => {
    if (found !== null) return
    if (ts.isFunctionDeclaration(node) && node.name?.text === functionName && node.body) {
      walkFunction(node.body)
      return
    }
    ts.forEachChild(node, findFunction)
  }
  findFunction(sf)
  return found
}

describe("unified overlay z-index hierarchy contract", () => {
  it("layers tab-bar (40) < shell-popover (45) < modal (50) < popover (60) < menu (70) < tooltip (80)", () => {
    const measured = new Map<string, ExtractedOverlayZIndex>()
    for (const spec of OVERLAY_SPECS) {
      const result = extractOverlayZIndex(parseTs(spec.file), spec.functionName, spec.jsxTag)
      expect(
        result?.defaultZ ?? null,
        `${spec.label} (${spec.file}:${spec.functionName} <${spec.jsxTag}>)`,
      ).toBe(spec.expectedZ)
      if (spec.expectedShellZ !== undefined) {
        expect(
          result?.shellZ ?? null,
          `${spec.label} shell layer (${spec.file}:${spec.functionName} <${spec.jsxTag}>)`,
        ).toBe(spec.expectedShellZ)
      }
      measured.set(spec.label, result!)
    }

    const desktopTabBarLayer = measured.get("desktop tab bar")!.defaultZ
    const shellPopoverPositionerLayer = measured.get("popover positioner")!.shellZ!
    const shellPopoverContentLayer = measured.get("popover content positioner")!.shellZ!
    const modalLayer = measured.get("dialog viewport")!.defaultZ
    const floatingPopoverLayer = measured.get("popover content positioner")!.defaultZ
    const menuLayer = measured.get("context-menu positioner")!.defaultZ
    const tooltipLayer = measured.get("tooltip positioner")!.defaultZ

    expect(shellPopoverPositionerLayer).toBe(shellPopoverContentLayer)
    expect(desktopTabBarLayer).toBeLessThan(shellPopoverContentLayer)
    expect(shellPopoverContentLayer).toBeLessThan(modalLayer)
    expect(modalLayer).toBeLessThan(floatingPopoverLayer)
    expect(floatingPopoverLayer).toBeLessThan(menuLayer)
    expect(menuLayer).toBeLessThan(tooltipLayer)
    expect(measured.get("context-menu backdrop")!.defaultZ).toBe(menuLayer)
    expect(measured.get("dropdown-menu positioner")!.defaultZ).toBe(menuLayer)
    expect(measured.get("select positioner")!.defaultZ).toBe(menuLayer)
  })

  it("rejects synthetic z-index regressions on ContextMenu or Popover", () => {
    const brokenContextMenu = parseTsFixture(`
      function ContextMenuContent() {
        return (
          <>
            <ContextMenuPrimitive.Backdrop data-slot="context-menu-backdrop" className="fixed inset-0 z-50" />
            <ContextMenuSafeAreaPositioner className="isolate z-50 outline-none" />
          </>
        )
      }
    `, "context-menu.tsx")
    expect(extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuPrimitive.Backdrop")?.defaultZ)
      .toBe(50)
    expect(extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuSafeAreaPositioner")?.defaultZ)
      .toBe(50)

    const inlinePopover = parseTsFixture(`
      function PopoverContent() {
        return <PopoverSafeAreaPositioner style={{ zIndex: 60 }} />
      }
    `, "popover.tsx")
    expect(extractOverlayZIndex(inlinePopover, "PopoverContent", "PopoverSafeAreaPositioner")?.defaultZ).toBe(60)
    expect(
      extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuSafeAreaPositioner")!.defaultZ,
    ).toBeLessThan(
      extractOverlayZIndex(inlinePopover, "PopoverContent", "PopoverSafeAreaPositioner")!.defaultZ,
    )

    const brokenLayeredPopover = parseTsFixture(`
      function PopoverContent() {
        const resolvedLayer = "shell"
        return (
          <PopoverSafeAreaPositioner
            style={resolvedLayer === "shell" ? { zIndex: 55 } : { zIndex: 60 }}
          />
        )
      }
    `, "popover.tsx")
    const layered = extractOverlayZIndex(brokenLayeredPopover, "PopoverContent", "PopoverSafeAreaPositioner")
    expect(layered).toEqual({ shellZ: 55, defaultZ: 60 })
    expect(layered!.shellZ).toBeGreaterThan(50)
  })
})
