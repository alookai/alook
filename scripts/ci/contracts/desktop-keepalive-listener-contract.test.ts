import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  collectMatchingFiles,
  isIdent,
  isProductionSourcePath,
  lineOf,
  memberAccess,
  propName,
  strLit,
  unwrap,
} from "./ast-scan-helpers"

const ROOT = resolve(import.meta.dirname, "../../..")
const WEB_SRC = resolve(ROOT, "src/web/src")
const MAXIMIZE_RECT_SYNC_PATH = "src/web/src/hooks/use-desktop-maximize-rect-sync.ts"
const THEME_COLOR_SYNC_PATH = "src/web/src/components/theme/theme-color-sync.tsx"
const PORTAL_HOST_ATTR_SPECS = new Set([
  "@/lib/theme/registry-core",
  "@/lib/theme/pack-contract",
])
const PORTAL_HOST_ATTR_SYMBOL = "THEME_PORTAL_HOST_ATTR"
const ALLOWED_BODY_SUBTREE_ATTR_FILTER = new Set([
  "data-community-mobile-surface",
  "data-community-startup-frame",
])

function parseTsx(fileName: string, source: string): ts.SourceFile {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind)
}

function resolveExpr(
  expr: ts.Expression,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): ts.Expression {
  const u = unwrap(expr)
  if (ts.isIdentifier(u) && !seen.has(u.text)) {
    const init = varInits.get(u.text)
    if (init) {
      seen.add(u.text)
      return resolveExpr(init, varInits, seen)
    }
  }
  return u
}

function isDocumentBodyExpr(
  expr: ts.Expression,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): boolean {
  const u = resolveExpr(expr, varInits, seen)
  const member = memberAccess(u)
  if (!member || member.prop !== "body") return false
  const obj = resolveExpr(member.obj, varInits, new Set(seen))
  return isIdent(obj, "document")
}

function isTrueBooleanExpr(
  expr: ts.Expression,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): boolean {
  const u = resolveExpr(expr, varInits, seen)
  return u.kind === ts.SyntaxKind.TrueKeyword
}

function hasObjectBooleanTrue(
  expr: ts.Expression,
  targetProp: string,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): boolean {
  const u = resolveExpr(expr, varInits, seen)
  if (!ts.isObjectLiteralExpression(u)) return false
  for (const prop of u.properties) {
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === targetProp) {
      if (isTrueBooleanExpr(prop.initializer, varInits, new Set(seen))) return true
    } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetProp) {
      if (isTrueBooleanExpr(prop.name, varInits, new Set(seen))) return true
    } else if (ts.isSpreadAssignment(prop)) {
      if (hasObjectBooleanTrue(prop.expression, targetProp, varInits, new Set(seen))) return true
    }
  }
  return false
}

function getObjectPropExpr(
  expr: ts.Expression,
  targetProp: string,
  varInits: ReadonlyMap<string, ts.Expression>,
  seen = new Set<string>(),
): ts.Expression | null {
  const u = resolveExpr(expr, varInits, seen)
  if (!ts.isObjectLiteralExpression(u)) return null
  for (const prop of u.properties) {
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === targetProp) {
      return resolveExpr(prop.initializer, varInits, new Set(seen))
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === targetProp) {
      return resolveExpr(prop.name, varInits, new Set(seen))
    }
    if (ts.isSpreadAssignment(prop)) {
      const fromSpread = getObjectPropExpr(prop.expression, targetProp, varInits, new Set(seen))
      if (fromSpread) return fromSpread
    }
  }
  return null
}

function isPinnedThemeColorSurfaceFilter(
  expr: ts.Expression,
  varInits: ReadonlyMap<string, ts.Expression>,
): boolean {
  if (hasObjectBooleanTrue(expr, "childList", varInits)) return false
  if (hasObjectBooleanTrue(expr, "characterData", varInits)) return false
  const filterExpr = getObjectPropExpr(expr, "attributeFilter", varInits)
  if (!filterExpr || !ts.isArrayLiteralExpression(filterExpr) || filterExpr.elements.length === 0) {
    return false
  }
  return filterExpr.elements.every((el) => {
    const lit = ts.isExpression(el) ? strLit(resolveExpr(el, varInits)) : null
    return lit !== null && ALLOWED_BODY_SUBTREE_ATTR_FILTER.has(lit)
  })
}

function verifyThemePortalHostAttrUsage(sf: ts.SourceFile, relPath: string): string[] {
  const violations: string[] = []
  let importedLocalName: string | null = null
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || stmt.importClause?.isTypeOnly) continue
    const spec = strLit(stmt.moduleSpecifier)
    if (!spec || !PORTAL_HOST_ATTR_SPECS.has(spec)) continue
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      if (el.isTypeOnly) continue
      const orig = el.propertyName?.text ?? el.name.text
      if (orig === PORTAL_HOST_ATTR_SYMBOL) {
        importedLocalName = el.name.text
        break
      }
    }
  }

  let referencedInValueExpr = false
  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) return
    if (ts.isStringLiteralLike(node) && /data-(?:alook-)?theme-portal-host/.test(node.text)) {
      violations.push(
        `${relPath}:${lineOf(sf, node)} hardcodes portal host attribute string; `
        + `use ${PORTAL_HOST_ATTR_SYMBOL} from "@/lib/theme/registry-core"`,
      )
    }
    if (
      importedLocalName
      && ts.isIdentifier(node)
      && node.text === importedLocalName
      && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
      && !ts.isTypeReferenceNode(node.parent)
    ) {
      referencedInValueExpr = true
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)

  if (!importedLocalName || !referencedInValueExpr) {
    violations.push(
      `${relPath}: must import and reference ${PORTAL_HOST_ATTR_SYMBOL} from "@/lib/theme/registry-core"`,
    )
  }
  return violations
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

  const observeCalls: ts.CallExpression[] = []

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
          const propNameText = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf)
          if (propNameText === "active" && ts.isIdentifier(el.name)) {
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

      const member = memberAccess(node.expression)
      if (member && member.prop === "observe" && node.arguments.length >= 2) {
        observeCalls.push(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  // 1. Forbid ANY document.body MutationObserver with subtree: true (including indirect vars/spreads),
  //    except the single pinned narrow attributeFilter-only surface observer in theme-color-sync.tsx.
  let pinnedThemeColorSurfaceObservers = 0
  for (const call of observeCalls) {
    const target = call.arguments[0]!
    const opts = call.arguments[1]!
    if (!isDocumentBodyExpr(target, varInits) || !hasObjectBooleanTrue(opts, "subtree", varInits)) {
      continue
    }
    if (relPath === THEME_COLOR_SYNC_PATH && isPinnedThemeColorSurfaceFilter(opts, varInits)) {
      pinnedThemeColorSurfaceObservers += 1
      if (pinnedThemeColorSurfaceObservers <= 1) continue
    }
    violations.push(
      `${relPath}:${lineOf(sf, call)} forbids document.body MutationObserver with subtree: true`,
    )
  }

  // 1b. Lock THEME_PORTAL_HOST_ATTR SSOT in use-desktop-maximize-rect-sync.ts
  if (relPath === MAXIMIZE_RECT_SYNC_PATH) {
    violations.push(...verifyThemePortalHostAttrUsage(sf, relPath))
  }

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

    const badIndirectObserver = `
      const OPTS = { attributes: true, subtree: true } as const
      export function badIndirect(mo: MutationObserver) {
        const body = document.body
        mo.observe(body, OPTS)
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/hooks/bad-indirect-observer.ts", badIndirectObserver),
    ).toHaveLength(1)

    const badSpreadObserver = `
      const BASE = { subtree: true }
      export function badSpread(mo: MutationObserver) {
        mo.observe(document.body, { ...BASE, childList: true })
      }
    `
    expect(
      scanKeepaliveListenerViolations("src/web/src/hooks/bad-spread-observer.ts", badSpreadObserver),
    ).toHaveLength(1)

    const badThemeColorUnfiltered = `
      export function badThemeSync(mo: MutationObserver) {
        mo.observe(document.body, { subtree: true, attributes: true })
      }
    `
    expect(
      scanKeepaliveListenerViolations(THEME_COLOR_SYNC_PATH, badThemeColorUnfiltered),
    ).toHaveLength(1)

    const badThemeColorChildList = `
      export function badThemeSync(mo: MutationObserver) {
        mo.observe(document.body, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ["data-community-mobile-surface"],
        })
      }
    `
    expect(
      scanKeepaliveListenerViolations(THEME_COLOR_SYNC_PATH, badThemeColorChildList),
    ).toHaveLength(1)

    const badFakePortalHostAttr = `
      // THEME_PORTAL_HOST_ATTR comment must not bypass SSOT lock
      const SEL = "[data-alook-theme-portal-host]"
      export const x = SEL
    `
    expect(
      scanKeepaliveListenerViolations(MAXIMIZE_RECT_SYNC_PATH, badFakePortalHostAttr).length,
    ).toBeGreaterThanOrEqual(2)

    const goodPortalHostAttr = `
      import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/registry-core"
      const SEL = \`[\${THEME_PORTAL_HOST_ATTR}]\`
      export const x = SEL
    `
    expect(scanKeepaliveListenerViolations(MAXIMIZE_RECT_SYNC_PATH, goodPortalHostAttr)).toEqual([])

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
