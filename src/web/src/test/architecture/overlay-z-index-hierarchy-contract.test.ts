import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, unwrapTsExpression } from "./ts-scan-utils"

interface OverlayLayerSpec {
  file: string
  functionName: string
  jsxTag: string
  expectedZ: number
  label: string
}

const OVERLAY_SPECS: readonly OverlayLayerSpec[] = [
  { file: "components/ui/dialog.tsx", functionName: "DialogOverlay", jsxTag: "SwipeBackdrop", expectedZ: 50, label: "dialog overlay" },
  { file: "components/ui/dialog.tsx", functionName: "DialogContent", jsxTag: "SwipeViewport", expectedZ: 50, label: "dialog viewport" },
  { file: "components/ui/alert-dialog.tsx", functionName: "AlertDialogOverlay", jsxTag: "SwipeBackdrop", expectedZ: 50, label: "alert-dialog overlay" },
  { file: "components/ui/alert-dialog.tsx", functionName: "AlertDialogContent", jsxTag: "SwipeViewport", expectedZ: 50, label: "alert-dialog viewport" },
  { file: "components/ui/sheet.tsx", functionName: "SheetOverlay", jsxTag: "SwipeBackdrop", expectedZ: 50, label: "sheet overlay" },
  { file: "components/ui/sheet.tsx", functionName: "SheetContent", jsxTag: "SwipeViewport", expectedZ: 50, label: "sheet viewport" },
  { file: "components/ui/popover.tsx", functionName: "PopoverPositioner", jsxTag: "PopoverPrimitive.Positioner", expectedZ: 60, label: "popover positioner" },
  { file: "components/ui/popover.tsx", functionName: "PopoverContent", jsxTag: "PopoverSafeAreaPositioner", expectedZ: 60, label: "popover content positioner" },
  { file: "components/ui/dropdown-menu.tsx", functionName: "DropdownMenuContent", jsxTag: "DropdownMenuSafeAreaPositioner", expectedZ: 70, label: "dropdown-menu positioner" },
  { file: "components/ui/select.tsx", functionName: "SelectContent", jsxTag: "SelectSafeAreaPositioner", expectedZ: 70, label: "select positioner" },
  { file: "components/ui/context-menu.tsx", functionName: "ContextMenuContent", jsxTag: "ContextMenuPrimitive.Backdrop", expectedZ: 70, label: "context-menu backdrop" },
  { file: "components/ui/context-menu.tsx", functionName: "ContextMenuContent", jsxTag: "ContextMenuSafeAreaPositioner", expectedZ: 70, label: "context-menu positioner" },
  { file: "components/ui/tooltip.tsx", functionName: "TooltipContent", jsxTag: "TooltipSafeAreaPositioner", expectedZ: 80, label: "tooltip positioner" },
]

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

function extractZIndexFromJsx(node: ts.JsxOpeningElement | ts.JsxSelfClosingElement): number | null {
  const classAttr = getJsxAttribute(node.attributes, "className")
  if (classAttr?.initializer) {
    for (const literal of collectStringLiterals(classAttr.initializer)) {
      for (const token of literal.split(/\s+/)) {
        const match = /^z-(\d+)$/.exec(token)
        if (match) return Number(match[1])
      }
    }
  }
  const styleAttr = getJsxAttribute(node.attributes, "style")
  if (styleAttr?.initializer && ts.isJsxExpression(styleAttr.initializer) && styleAttr.initializer.expression) {
    const expr = unwrapTsExpression(styleAttr.initializer.expression)
    if (ts.isObjectLiteralExpression(expr)) {
      for (const prop of expr.properties) {
        if (
          ts.isPropertyAssignment(prop)
          && ts.isIdentifier(prop.name)
          && prop.name.text === "zIndex"
        ) {
          const val = unwrapTsExpression(prop.initializer)
          if (ts.isNumericLiteral(val)) return Number(val.text)
        }
      }
    }
  }
  return null
}

function extractOverlayZIndex(sf: ts.SourceFile, functionName: string, jsxTag: string): number | null {
  let found: number | null = null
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
  it("layers dialog/alert-dialog/sheet (50) < popover (60) < dropdown-menu/select/context-menu (70) < tooltip (80)", () => {
    const measured = new Map<string, number>()
    for (const spec of OVERLAY_SPECS) {
      const z = extractOverlayZIndex(parseTs(spec.file), spec.functionName, spec.jsxTag)
      expect(z, `${spec.label} (${spec.file}:${spec.functionName} <${spec.jsxTag}>)`).toBe(spec.expectedZ)
      measured.set(spec.label, z!)
    }

    const modalLayer = measured.get("dialog viewport")!
    const popoverLayer = measured.get("popover content positioner")!
    const menuLayer = measured.get("context-menu positioner")!
    const tooltipLayer = measured.get("tooltip positioner")!

    expect(modalLayer).toBeLessThan(popoverLayer)
    expect(popoverLayer).toBeLessThan(menuLayer)
    expect(menuLayer).toBeLessThan(tooltipLayer)
    expect(measured.get("context-menu backdrop")).toBe(measured.get("context-menu positioner"))
    expect(measured.get("context-menu positioner")).toBe(measured.get("dropdown-menu positioner"))
    expect(measured.get("context-menu positioner")).toBe(measured.get("select positioner"))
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
    expect(extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuPrimitive.Backdrop")).toBe(50)
    expect(extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuSafeAreaPositioner")).toBe(50)

    const inlinePopover = parseTsFixture(`
      function PopoverContent() {
        return <PopoverSafeAreaPositioner style={{ zIndex: 60 }} />
      }
    `, "popover.tsx")
    expect(extractOverlayZIndex(inlinePopover, "PopoverContent", "PopoverSafeAreaPositioner")).toBe(60)
    expect(
      extractOverlayZIndex(brokenContextMenu, "ContextMenuContent", "ContextMenuSafeAreaPositioner")!,
    ).toBeLessThan(
      extractOverlayZIndex(inlinePopover, "PopoverContent", "PopoverSafeAreaPositioner")!,
    )
  })
})
