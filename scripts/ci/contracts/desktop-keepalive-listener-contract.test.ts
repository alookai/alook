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

function calleeName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text
  return null
}

function expressionDependsOnPaneActive(
  expr: ts.Expression,
  paneVars: ReadonlySet<string>,
  paneActiveVars: ReadonlySet<string>,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): boolean {
  let matched = false
  const walk = (node: ts.Node) => {
    if (matched) return
    if (
      ts.isPropertyAccessExpression(node)
      && node.name.text === "active"
      && ts.isIdentifier(node.expression)
      && paneVars.has(node.expression.text)
    ) {
      matched = true
      return
    }
    if (ts.isIdentifier(node)) {
      if (paneActiveVars.has(node.text)) {
        matched = true
        return
      }
      if (!seen.has(node.text)) {
        const init = varInits.get(node.text)
        if (init) {
          seen.add(node.text)
          if (expressionDependsOnPaneActive(init, paneVars, paneActiveVars, varInits, seen)) {
            matched = true
            return
          }
        }
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(expr)
  return matched
}

export function scanKeepaliveListenerViolations(relPath: string, source: string): string[] {
  const sf = parseTsx(relPath, source)
  const violations: string[] = []
  let callsIsTauri = false
  let callsIsMobile = false
  let callsDesktopPaneItem = false
  const paneVars = new Set<string>()
  const paneActiveVars = new Set<string>()
  const varInits = new Map<string, ts.Expression>()
  const slideNavCalls: ts.CallExpression[] = []

  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isIdentifier(node.name)) {
        varInits.set(node.name.text, node.initializer)
        if (ts.isCallExpression(node.initializer) && calleeName(node.initializer.expression) === "useDesktopPaneItem") {
          paneVars.add(node.name.text)
        }
      } else if (
        ts.isObjectBindingPattern(node.name)
        && ts.isCallExpression(node.initializer)
        && calleeName(node.initializer.expression) === "useDesktopPaneItem"
      ) {
        for (const el of node.name.elements) {
          const propName = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf)
          if (propName === "active" && ts.isIdentifier(el.name)) {
            paneActiveVars.add(el.name.text)
          }
        }
      }
    }

    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression)
      if (name === "isTauri") callsIsTauri = true
      if (name === "isMobile") callsIsMobile = true
      if (name === "useDesktopPaneItem") callsDesktopPaneItem = true
      if (name === "useSlideKeyboardNav") slideNavCalls.push(node)

      // 1. Forbid MutationObserver.observe(document.body, { childList: true, subtree: true })
      if (
        ts.isPropertyAccessExpression(node.expression)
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
            `${relPath}:${lineOf(sf, node)} forbids document.body MutationObserver with `
            + "{ childList: true, subtree: true }",
          )
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  // 2. Mobile-only use-native-* hooks that call isTauri() must also call isMobile()
  if (
    /^src\/web\/src\/hooks\/(?:.*\/)?use-native-[^/]+\.tsx?$/.test(relPath)
    && !relPath.includes("desktop")
    && !relPath.includes("system-notifications")
    && !relPath.includes("route-guard")
    && callsIsTauri
    && !callsIsMobile
  ) {
    violations.push(
      `${relPath}: mobile-oriented use-native-* hook calls isTauri() without gating on isMobile()`,
    )
  }

  // 3. Pages calling useDesktopPaneItem() + useSlideKeyboardNav() must bind enabled to pane active
  if (
    relPath.startsWith("src/web/src/components/community/pages/")
    && callsDesktopPaneItem
    && slideNavCalls.length > 0
  ) {
    for (const call of slideNavCalls) {
      const arg = call.arguments[0]
      let enabledExpr: ts.Expression | null = null
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === "enabled") {
            enabledExpr = prop.initializer
          } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "enabled") {
            enabledExpr = prop.name
          }
        }
      }
      if (!enabledExpr || !expressionDependsOnPaneActive(enabledExpr, paneVars, paneActiveVars, varInits)) {
        violations.push(
          `${relPath}:${lineOf(sf, call)} useSlideKeyboardNav({ enabled }) must depend on `
          + "useDesktopPaneItem().active",
        )
      }
    }
  }

  return violations
}

describe("desktop keep-alive and idle-listener hygiene contract", () => {
  it("enforces body observer, mobile-gated use-native-* hooks, and paneItem.active keyboard nav", () => {
    const files = collectMatchingFiles(ROOT, WEB_SRC, (rel) => isProductionSourcePath(rel))
    const violations = files.flatMap((rel) =>
      scanKeepaliveListenerViolations(rel, readFileSync(resolve(ROOT, rel), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("catches synthetic AST violations (including comment/unrelated-var decoys) and passes clean code", () => {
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

    const badNativeCommentDecoy = `
      import { isTauri } from "@alook/shared/mode"
      // isMobile() comment must not satisfy AST rule
      export function useNativeFoo() { if (!isTauri()) return }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/hooks/use-native-foo.ts", badNativeCommentDecoy),
    ).toHaveLength(1)

    const goodNativeHook = `
      import { isMobile, isTauri } from "@alook/shared/mode"
      export function useNativeFoo() { if (!isTauri() || !isMobile()) return }
    `
    expect(scanKeepaliveListenerViolations("src/web/src/hooks/use-native-foo.ts", goodNativeHook)).toEqual([])

    const badSlidesDecoy = `
      export function BadSlides({ open, other }: { open: boolean; other: { active: boolean } }) {
        const paneItem = useDesktopPaneItem()
        const unrelated = other.active
        useSlideKeyboardNav({ enabled: open && unrelated })
        return paneItem
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/components/community/pages/bad-slides.tsx", badSlidesDecoy),
    ).toHaveLength(1)

    const goodSlides = `
      export function GoodSlides({ open }: { open: boolean }) {
        const paneItem = useDesktopPaneItem()
        const paneActive = paneItem ? paneItem.active : true
        useSlideKeyboardNav({ enabled: open && paneActive })
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/components/community/pages/good-slides.tsx", goodSlides),
    ).toEqual([])
  })
})
