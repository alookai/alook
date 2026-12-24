import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

function listProductionTsxFiles(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listProductionTsxFiles(fullPath))
      continue
    }
    if (!entry.name.endsWith(".tsx")) continue
    if (/\.(test|spec|stories)\.tsx$/.test(entry.name)) continue
    results.push(fullPath)
  }
  return results.sort()
}

function getJsxAttribute(attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

function extractClassTokens(attr: ts.JsxAttribute | undefined): Set<string> {
  const tokens = new Set<string>()
  if (!attr?.initializer) return tokens
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      for (const token of node.text.split(/\s+/)) {
        if (token) tokens.add(token)
      }
      return
    }
    if (ts.isTemplateExpression(node)) {
      for (const token of node.head.text.split(/\s+/)) {
        if (token) tokens.add(token)
      }
      for (const span of node.templateSpans) {
        visit(span.expression)
        for (const token of span.literal.text.split(/\s+/)) {
          if (token) tokens.add(token)
        }
      }
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(attr.initializer)
  return tokens
}

function containsGetTotalSizeCall(node: ts.Node): boolean {
  if (
    ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === "getTotalSize"
  ) {
    return true
  }
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && containsGetTotalSizeCall(child)) found = true
  })
  return found
}

function containsAnyIdentifier(node: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) return true
  let found = false
  ts.forEachChild(node, (child) => {
    if (!found && containsAnyIdentifier(child, names)) found = true
  })
  return found
}

function getStyleObjectLiteral(attributes: ts.JsxAttributes): ts.ObjectLiteralExpression | null {
  const styleAttr = getJsxAttribute(attributes, "style")
  if (!styleAttr?.initializer || !ts.isJsxExpression(styleAttr.initializer) || !styleAttr.initializer.expression) {
    return null
  }
  const expr = styleAttr.initializer.expression
  return ts.isObjectLiteralExpression(expr) ? expr : null
}

function getObjectPropertyInitializer(obj: ts.ObjectLiteralExpression, propName: string): ts.Expression | null {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (name === propName) return prop.initializer
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
      return prop.name
    }
  }
  return null
}

function hasZeroFlexShrinkStyle(styleObj: ts.ObjectLiteralExpression): boolean {
  const init = getObjectPropertyInitializer(styleObj, "flexShrink")
  if (!init) return false
  if (ts.isNumericLiteral(init)) return Number(init.text) === 0
  if (ts.isStringLiteral(init)) return init.text.trim() === "0"
  return false
}

function lineNumberOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function inspectVirtualListFlexbox(sourceText: string, fileLabel: string): {
  violations: string[]
  virtualCanvasCount: number
} {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const totalSizeVars = new Set<string>()
  const collectVars = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && containsGetTotalSizeCall(node.initializer)) {
      totalSizeVars.add(node.name.text)
    }
    ts.forEachChild(node, collectVars)
  }
  collectVars(sf)

  const violations: string[] = []
  let virtualCanvasCount = 0

  const visit = (node: ts.Node, inFlexColViewport: boolean): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf)
      const styleObj = getStyleObjectLiteral(node.attributes)
      if (styleObj) {
        const heightInit = getObjectPropertyInitializer(styleObj, "height")
        if (heightInit && (containsGetTotalSizeCall(heightInit) || (totalSizeVars.size > 0 && containsAnyIdentifier(heightInit, totalSizeVars)))) {
          virtualCanvasCount += 1
          const classes = extractClassTokens(getJsxAttribute(node.attributes, "className"))
          if (!classes.has("shrink-0") && !hasZeroFlexShrinkStyle(styleObj)) {
            violations.push(`${fileLabel}:${lineNumberOf(sf, node)} vertical virtual canvas must include shrink-0`)
          }
        }
      }
      if (tag === "ScrollArea") {
        const vpClasses = extractClassTokens(getJsxAttribute(node.attributes, "viewportClassName"))
        const ctClasses = extractClassTokens(getJsxAttribute(node.attributes, "contentClassName"))
        if (vpClasses.has("flex-col") && ctClasses.has("flex-1")) {
          violations.push(`${fileLabel}:${lineNumberOf(sf, node)} ScrollArea combines viewportClassName flex-col with contentClassName flex-1`)
        }
      }
      if (tag === "ScrollAreaContent" && inFlexColViewport) {
        const classes = extractClassTokens(getJsxAttribute(node.attributes, "className"))
        if (classes.has("flex-1")) {
          violations.push(`${fileLabel}:${lineNumberOf(sf, node)} ScrollAreaContent with flex-1 inside flex-col ScrollAreaViewport squashes tall content`)
        }
      }
    }

    if (ts.isJsxElement(node)) {
      const opening = node.openingElement
      const tag = opening.tagName.getText(sf)
      const nextInFlexColViewport = tag === "ScrollAreaViewport"
        ? extractClassTokens(getJsxAttribute(opening.attributes, "className")).has("flex-col")
        : inFlexColViewport
      visit(opening, inFlexColViewport)
      for (const child of node.children) visit(child, nextInFlexColViewport)
      return
    }
    ts.forEachChild(node, (child) => visit(child, inFlexColViewport))
  }

  visit(sf, false)
  return { violations, virtualCanvasCount }
}

describe("virtual list flexbox squashing contract", () => {
  it("guards every vertical virtual canvas with shrink-0 and forbids flex-col ScrollAreaViewport + flex-1 ScrollAreaContent", () => {
    const violations: string[] = []
    let virtualCanvasCount = 0

    for (const filePath of listProductionTsxFiles(SRC_ROOT)) {
      const sourceText = readFileSync(filePath, "utf8")
      if (!sourceText.includes("getTotalSize(") && !sourceText.includes("ScrollArea")) continue
      const relPath = `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
      const report = inspectVirtualListFlexbox(sourceText, relPath)
      virtualCanvasCount += report.virtualCanvasCount
      violations.push(...report.violations)
    }

    expect(virtualCanvasCount).toBeGreaterThanOrEqual(10)
    expect(violations).toEqual([])
  })

  it("rejects unsafely shrinkable virtual canvases and flex-col viewport + flex-1 content traps", () => {
    const bad = inspectVirtualListFlexbox(`
      function BadList({ v }: { v: { getTotalSize: () => number } }) {
        const total = v.getTotalSize()
        return (
          <ScrollAreaViewport className="flex flex-col">
            <ScrollAreaContent className="flex min-h-full flex-1 flex-col">
              <div className="relative w-full" style={{ height: v.getTotalSize() }} />
              <div className="relative w-full" style={{ height: total }} />
            </ScrollAreaContent>
          </ScrollAreaViewport>
        )
      }
      function BadComposite() {
        return <ScrollArea viewportClassName="flex flex-col" contentClassName="flex flex-1 flex-col" />
      }
    `, "fixture-bad.tsx")
    expect(bad.virtualCanvasCount).toBe(2)
    expect(bad.violations).toHaveLength(4)

    const good = inspectVirtualListFlexbox(`
      function GoodList({ v }: { v: { getTotalSize: () => number } }) {
        const total = v.getTotalSize()
        return (
          <ScrollAreaViewport className="min-h-0 flex-1 overflow-y-auto">
            <ScrollAreaContent className="flex min-h-full flex-col">
              <div className="relative w-full shrink-0" style={{ height: v.getTotalSize() }} />
              <div className="relative w-full" style={{ height: total, flexShrink: 0 }} />
            </ScrollAreaContent>
          </ScrollAreaViewport>
        )
      }
    `, "fixture-good.tsx")
    expect(good.virtualCanvasCount).toBe(2)
    expect(good.violations).toEqual([])
  })
})
