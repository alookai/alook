import ts from "typescript"
import { describe, expect, it } from "vitest"
import { parseTs, parseTsFixture, readSource, SRC_ROOT, walkProductionTs } from "./ts-scan-utils"

const POINTER_CAPTURE_PREFILTER_RE = /setPointerCapture|LostPointerCapture|lostpointercapture/

interface PointerCaptureAnalysis {
  hasSetPointerCapture: boolean
  hasLostPointerCaptureCleanup: boolean
  exportedLostCaptureHandlers: string[]
  boundLostCaptureIdentifiers: string[]
}

function analyzePointerCapture(sf: ts.SourceFile): PointerCaptureAnalysis {
  let hasSetPointerCapture = false
  let hasLostPointerCaptureCleanup = false
  const exportedLostCaptureHandlers = new Set<string>()
  const boundLostCaptureIdentifiers = new Set<string>()

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "setPointerCapture"
    ) {
      hasSetPointerCapture = true
    }

    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "addEventListener"
      && node.arguments.length >= 2
      && ts.isStringLiteral(node.arguments[0]!)
      && node.arguments[0]!.text === "lostpointercapture"
    ) {
      hasLostPointerCaptureCleanup = true
    }

    if (
      ts.isJsxAttribute(node)
      && ts.isIdentifier(node.name)
      && node.name.text === "onLostPointerCapture"
      && node.initializer
    ) {
      hasLostPointerCaptureCleanup = true
      const collectRefs = (expr: ts.Node): void => {
        if (ts.isPropertyAccessExpression(expr) && /LostPointerCapture$/.test(expr.name.text)) {
          boundLostCaptureIdentifiers.add(expr.name.text)
        } else if (ts.isIdentifier(expr) && /LostPointerCapture$/.test(expr.text)) {
          boundLostCaptureIdentifiers.add(expr.text)
        }
        ts.forEachChild(expr, collectRefs)
      }
      collectRefs(node.initializer)
    }

    if (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
      && ts.isIdentifier(node.name)
    ) {
      if (node.name.text === "onLostPointerCapture") {
        hasLostPointerCaptureCleanup = true
      } else if (/^on[A-Z]\w*LostPointerCapture$/.test(node.name.text)) {
        exportedLostCaptureHandlers.add(node.name.text)
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return {
    hasSetPointerCapture,
    hasLostPointerCaptureCleanup,
    exportedLostCaptureHandlers: [...exportedLostCaptureHandlers],
    boundLostCaptureIdentifiers: [...boundLostCaptureIdentifiers],
  }
}

describe("pointer capture lostpointercapture cleanup contract", () => {
  it("requires every production setPointerCapture site to pair with lostpointercapture cleanup", () => {
    const analyses = new Map<string, PointerCaptureAnalysis>()
    const allBoundHandlers = new Set<string>()

    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (!POINTER_CAPTURE_PREFILTER_RE.test(readSource(fileRel))) continue
      const analysis = analyzePointerCapture(parseTs(fileRel))
      analyses.set(fileRel, analysis)
      for (const name of analysis.boundLostCaptureIdentifiers) {
        allBoundHandlers.add(name)
      }
    }

    const captureFiles: string[] = []
    const violations: string[] = []
    for (const [fileRel, analysis] of analyses) {
      if (!analysis.hasSetPointerCapture) continue
      captureFiles.push(fileRel)
      const hasDelegatedCleanup = analysis.exportedLostCaptureHandlers.some((name) => allBoundHandlers.has(name))
      if (!analysis.hasLostPointerCaptureCleanup && !hasDelegatedCleanup) {
        violations.push(fileRel)
      }
    }

    expect(captureFiles.length).toBeGreaterThanOrEqual(10)
    expect(violations).toEqual([])
  })

  it("rejects synthetic setPointerCapture without lostpointercapture and accepts JSX or DOM listener cleanup", () => {
    const missing = analyzePointerCapture(parseTsFixture(`
      export function DragBox() {
        return <div onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)} />
      }
    `, "missing.tsx"))
    expect(missing.hasSetPointerCapture).toBe(true)
    expect(missing.hasLostPointerCaptureCleanup).toBe(false)

    const withJsx = analyzePointerCapture(parseTsFixture(`
      export function DragBox() {
        return (
          <div
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onLostPointerCapture={(e) => { if (e.target === e.currentTarget) void e }}
          />
        )
      }
    `, "jsx.tsx"))
    expect(withJsx.hasSetPointerCapture).toBe(true)
    expect(withJsx.hasLostPointerCaptureCleanup).toBe(true)

    const withDom = analyzePointerCapture(parseTsFixture(`
      export function attach(el: HTMLElement) {
        el.setPointerCapture(1)
        el.addEventListener("lostpointercapture", () => {})
      }
    `, "dom.ts"))
    expect(withDom.hasSetPointerCapture).toBe(true)
    expect(withDom.hasLostPointerCaptureCleanup).toBe(true)
  })
})
