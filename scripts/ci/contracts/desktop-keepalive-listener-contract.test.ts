import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { collectMatchingFiles, isProductionSourcePath, lineOf } from "./ast-scan-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const WEB_SRC = resolve(ROOT, "src/web/src")

function parseTsx(fileName: string, source: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
}

function hasObjectBooleanProp(obj: ts.ObjectLiteralExpression, name: string, expected: boolean): boolean {
  return obj.properties.some(
    (prop) =>
      ts.isPropertyAssignment(prop)
      && ((ts.isIdentifier(prop.name) && prop.name.text === name)
        || (ts.isStringLiteral(prop.name) && prop.name.text === name))
      && prop.initializer.kind === (expected ? ts.SyntaxKind.TrueKeyword : ts.SyntaxKind.FalseKeyword),
  )
}

export function scanKeepaliveListenerViolations(relPath: string, source: string): string[] {
  const sf = parseTsx(relPath, source)
  const violations: string[] = []
  const fullText = sf.getFullText()

  // 1. Forbid MutationObserver.observe(document.body, { childList: true, subtree: true })
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node)
      && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === "observe"
      && node.arguments.length >= 2
    ) {
      const targetText = node.arguments[0]!.getText(sf).trim()
      const opts = node.arguments[1]!
      if (
        targetText === "document.body"
        && ts.isObjectLiteralExpression(opts)
        && hasObjectBooleanProp(opts, "childList", true)
        && hasObjectBooleanProp(opts, "subtree", true)
      ) {
        violations.push(
          `${relPath}:${lineOf(sf, node)} forbids document.body MutationObserver with { childList: true, subtree: true }`,
        )
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  // 2. Mobile-only use-native-* hooks that check isTauri() must also gate with isMobile()
  if (
    /^src\/web\/src\/hooks\/(?:.*\/)?use-native-[^/]+\.tsx?$/.test(relPath)
    && !relPath.includes("desktop")
    && !relPath.includes("system-notifications")
    && !relPath.includes("route-guard")
    && /\bisTauri\s*\(/.test(fullText)
    && !/\bisMobile\s*\(/.test(fullText)
  ) {
    violations.push(
      `${relPath}: mobile-oriented use-native-* hook checks isTauri() without gating on isMobile()`,
    )
  }

  // 3. Pages consuming useDesktopPaneItem() alongside keyboard nav must respect paneItem.active
  if (
    relPath.startsWith("src/web/src/components/community/pages/")
    && /\buseDesktopPaneItem\s*\(/.test(fullText)
    && /\buseSlideKeyboardNav\s*\(/.test(fullText)
    && !/\.active\b/.test(fullText)
  ) {
    violations.push(
      `${relPath}: consumes useDesktopPaneItem() with keyboard nav without gating enabled on .active`,
    )
  }

  return violations
}

describe("desktop keep-alive and idle-listener hygiene contract", () => {
  it("enforces zero document.body subtree childList observers, mobile-gated use-native-* hooks, and paneItem.active keyboard nav", () => {
    const files = collectMatchingFiles(ROOT, WEB_SRC, (rel) => isProductionSourcePath(rel))
    const violations = files.flatMap((rel) =>
      scanKeepaliveListenerViolations(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("catches synthetic violations across all 3 rules and passes clean implementations", () => {
    const badObserver = `
      export function bad(mo: MutationObserver) {
        mo.observe(document.body, { childList: true, subtree: true })
      }
    `
    expect(scanKeepaliveListenerViolations("src/web/src/hooks/bad-observer.ts", badObserver)).toHaveLength(1)

    const goodObserver = `
      export function good(mo: MutationObserver) {
        mo.observe(document.body, { childList: true, subtree: false })
      }
    `
    expect(scanKeepaliveListenerViolations("src/web/src/hooks/good-observer.ts", goodObserver)).toEqual([])

    const badNativeHook = `
      import { isTauri } from "@alook/shared/mode"
      export function useNativeFoo() { if (!isTauri()) return }
    `
    expect(scanKeepaliveListenerViolations("src/web/src/hooks/use-native-foo.ts", badNativeHook)).toHaveLength(1)

    const goodNativeHook = `
      import { isMobile, isTauri } from "@alook/shared/mode"
      export function useNativeFoo() { if (!isTauri() || !isMobile()) return }
    `
    expect(scanKeepaliveListenerViolations("src/web/src/hooks/use-native-foo.ts", goodNativeHook)).toEqual([])

    const badSlides = `
      export function BadSlides({ open }: { open: boolean }) {
        const embedded = Boolean(useDesktopPaneItem())
        useSlideKeyboardNav({ enabled: open })
        return embedded
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/components/community/pages/bad-slides.tsx", badSlides),
    ).toHaveLength(1)

    const goodSlides = `
      export function GoodSlides({ open }: { open: boolean }) {
        const paneItem = useDesktopPaneItem()
        useSlideKeyboardNav({ enabled: open && (paneItem ? paneItem.active : true) })
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/components/community/pages/good-slides.tsx", goodSlides),
    ).toEqual([])
  })
})
