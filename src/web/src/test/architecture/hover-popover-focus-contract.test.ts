import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const ACTIVE_SESSIONS_COUNTER_PATH = path.join(SRC_ROOT, "components/community/shell/rail/active-sessions-rail-counter.tsx")

const POPOVER_MODULES = new Set(["@/components/ui/popover", "@base-ui/react/popover"])
const HOVER_EVENT_ATTRS = new Set(["onPointerEnter", "onMouseEnter"])

const UI_EXPORT_BY_ROLE: Readonly<Record<string, ReadonlySet<string>>> = {
  Root: new Set(["Popover"]),
  Trigger: new Set(["PopoverTrigger"]),
  Popup: new Set(["PopoverContent", "PopoverPopup"]),
}

const compareCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

function listProductionSources(dir: string): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) results.push(...listProductionSources(fullPath))
    else if (/\.(?:ts|tsx)$/.test(entry.name) && !/\.(?:test|spec|stories)\.(?:ts|tsx)$/.test(entry.name)) {
      results.push(fullPath)
    }
  }
  return results.sort(compareCodePoint)
}

function relFromSrc(filePath: string): string {
  return `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
}

function getJsxAttribute(attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) return prop
  }
  return undefined
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr
  while (true) {
    if (
      ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isSatisfiesExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
    ) {
      current = current.expression
    } else {
      return current
    }
  }
}

function isUndefinedLikeExpr(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  return (ts.isIdentifier(inner) && inner.text === "undefined") || ts.isVoidExpression(inner)
}

function isTruthyJsxBooleanAttr(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr) return false
  if (!attr.initializer) return true
  if (ts.isJsxExpression(attr.initializer)) {
    if (!attr.initializer.expression) return false
    const inner = unwrapExpression(attr.initializer.expression)
    return (
      inner.kind !== ts.SyntaxKind.FalseKeyword
      && inner.kind !== ts.SyntaxKind.NullKeyword
      && !isUndefinedLikeExpr(inner)
    )
  }
  return true
}

function isFunctionBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
  )
}

function isSafeInitialFocusFunctionBody(body: ts.ConciseBody): boolean {
  if (!ts.isBlock(body)) {
    const inner = unwrapExpression(body)
    return inner.kind !== ts.SyntaxKind.TrueKeyword && !isUndefinedLikeExpr(inner)
  }

  const returns: ts.ReturnStatement[] = []
  const collectReturns = (node: ts.Node) => {
    if (node !== body && isFunctionBoundary(node)) return
    if (ts.isReturnStatement(node)) {
      returns.push(node)
      return
    }
    ts.forEachChild(node, collectReturns)
  }
  collectReturns(body)

  if (returns.length === 0) return false
  if (returns.some((ret) => !ret.expression || isUndefinedLikeExpr(ret.expression))) return false
  if (returns.every((ret) => unwrapExpression(ret.expression!).kind === ts.SyntaxKind.TrueKeyword)) return false
  return true
}

function isSafeHoverInitialFocusExpr(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr)
  if (inner.kind === ts.SyntaxKind.FalseKeyword) return true
  if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
    return isSafeInitialFocusFunctionBody(inner.body)
  }
  if (ts.isConditionalExpression(inner)) {
    return isSafeHoverInitialFocusExpr(inner.whenTrue) && isSafeHoverInitialFocusExpr(inner.whenFalse)
  }
  return false
}

function isSafeHoverInitialFocusAttr(attr: ts.JsxAttribute | undefined): boolean {
  return Boolean(
    attr?.initializer
    && ts.isJsxExpression(attr.initializer)
    && attr.initializer.expression
    && isSafeHoverInitialFocusExpr(attr.initializer.expression),
  )
}

function getJsxTagChain(tagName: ts.JsxTagNameExpression): string[] | null {
  if (ts.isIdentifier(tagName)) return [tagName.text]
  if (ts.isPropertyAccessExpression(tagName)) {
    const left = getJsxTagChain(tagName.expression as ts.JsxTagNameExpression)
    return left ? [...left, tagName.name.text] : null
  }
  return null
}

function collectHoverPopoverFocusViolations(fileLabel: string, sourceText: string): {
  inspectedHoverPopovers: string[]
  violations: string[]
} {
  const kind = fileLabel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, kind)

  const rootTags = new Set<string>()
  const triggerTags = new Set<string>()
  const popupTags = new Set<string>()
  const primitiveNamespaces = new Set<string>()
  const moduleNamespaces = new Set<string>()
  const uiNamespaces = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const mod = stmt.moduleSpecifier.text
    if (!POPOVER_MODULES.has(mod)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings) continue

    if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        const imported = spec.propertyName?.text ?? spec.name.text
        const local = spec.name.text
        if (mod === "@base-ui/react/popover" && imported === "Popover") primitiveNamespaces.add(local)
        else if (imported === "Popover") rootTags.add(local)
        else if (imported === "PopoverTrigger") triggerTags.add(local)
        else if (imported === "PopoverContent" || imported === "PopoverPopup") popupTags.add(local)
      }
    } else if (ts.isNamespaceImport(bindings)) {
      if (mod === "@base-ui/react/popover") moduleNamespaces.add(bindings.name.text)
      else uiNamespaces.add(bindings.name.text)
    }
  }

  if (rootTags.size === 0 && primitiveNamespaces.size === 0 && moduleNamespaces.size === 0 && uiNamespaces.size === 0) {
    return { inspectedHoverPopovers: [], violations: [] }
  }

  const matchesTag = (tag: ts.JsxTagNameExpression, names: Set<string>, role: "Root" | "Trigger" | "Popup"): boolean => {
    const chain = getJsxTagChain(tag)
    if (!chain) return false
    if (chain.length === 1) return names.has(chain[0]!)
    if (chain.length === 2) {
      return (primitiveNamespaces.has(chain[0]!) && chain[1] === role)
        || (uiNamespaces.has(chain[0]!) && Boolean(UI_EXPORT_BY_ROLE[role]?.has(chain[1]!)))
    }
    return chain.length === 3 && moduleNamespaces.has(chain[0]!) && chain[1] === "Popover" && chain[2] === role
  }

  const hasHoverAttr = (attributes: ts.JsxAttributes): boolean =>
    attributes.properties.some(
      (prop) => ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && HOVER_EVENT_ATTRS.has(prop.name.text),
    )

  const inspectedHoverPopovers: string[] = []
  const violations: string[] = []

  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && matchesTag(node.openingElement.tagName, rootTags, "Root")) {
      const isControlled = Boolean(getJsxAttribute(node.openingElement.attributes, "open"))
      let hasManualHover = hasHoverAttr(node.openingElement.attributes)
      let hasOpenOnHover = false
      const popups: Array<{ tag: string; line: number; initialFocusAttr: ts.JsxAttribute | undefined }> = []

      if (isControlled && !hasManualHover) {
        let cursor: ts.Node | undefined = node.parent
        while (cursor && !isFunctionBoundary(cursor)) {
          if (ts.isJsxElement(cursor)) {
            if (matchesTag(cursor.openingElement.tagName, rootTags, "Root")) break
            if (hasHoverAttr(cursor.openingElement.attributes)) { hasManualHover = true; break }
          }
          cursor = cursor.parent
        }
      }

      const inspectTagElement = (tag: ts.JsxTagNameExpression, attrs: ts.JsxAttributes, insidePopupBody: boolean): boolean => {
        if (matchesTag(tag, popupTags, "Popup")) {
          if (hasHoverAttr(attrs)) hasManualHover = true
          popups.push({
            tag: tag.getText(sf),
            line: sf.getLineAndCharacterOfPosition(tag.getStart(sf)).line + 1,
            initialFocusAttr: getJsxAttribute(attrs, "initialFocus"),
          })
          return true
        }
        if (!insidePopupBody) {
          if (matchesTag(tag, triggerTags, "Trigger") && isTruthyJsxBooleanAttr(getJsxAttribute(attrs, "openOnHover"))) {
            hasOpenOnHover = true
          }
          if (hasHoverAttr(attrs)) hasManualHover = true
          ts.forEachChild(attrs, (child) => walkSubtree(child, false))
        }
        return false
      }

      const walkSubtree = (sub: ts.Node, insidePopupBody: boolean) => {
        if (sub !== node && ts.isJsxElement(sub) && matchesTag(sub.openingElement.tagName, rootTags, "Root")) return
        if (ts.isJsxElement(sub)) {
          const isPopup = inspectTagElement(sub.openingElement.tagName, sub.openingElement.attributes, insidePopupBody)
          for (const child of sub.children) walkSubtree(child, insidePopupBody || isPopup)
          return
        }
        if (ts.isJsxSelfClosingElement(sub)) {
          inspectTagElement(sub.tagName, sub.attributes, insidePopupBody)
          return
        }
        ts.forEachChild(sub, (child) => walkSubtree(child, insidePopupBody))
      }

      walkSubtree(node, false)

      // Uncontrolled <Popover> + <PopoverTrigger openOnHover /> relies on Base UI's REASONS.triggerHover
      // to disable FloatingFocusManager on hover; manual hover or controlled openOnHover bypasses it.
      if ((hasManualHover || (isControlled && hasOpenOnHover)) && popups.length > 0) {
        inspectedHoverPopovers.push(fileLabel)
        for (const popup of popups) {
          if (!isSafeHoverInitialFocusAttr(popup.initialFocusAttr)) {
            violations.push(
              `${fileLabel}:${popup.line} <${popup.tag}> in hover-triggered <Popover> must pass explicit initialFocus={false} or a safe openType predicate to prevent hover focus hijacking`,
            )
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { inspectedHoverPopovers, violations }
}

describe("Hover-triggered Popover initialFocus static contract", () => {
  it("requires every hover-triggered <Popover> popup across src/web/src to explicitly declare safe initialFocus", () => {
    const inspectedHoverPopovers: string[] = []
    const violations: string[] = []

    for (const filePath of listProductionSources(SRC_ROOT)) {
      const rel = relFromSrc(filePath)
      if (rel === "src/components/ui/popover.tsx") continue
      const text = readFileSync(filePath, "utf8")
      if (!/popover/i.test(text)) continue

      const result = collectHoverPopoverFocusViolations(rel, text)
      inspectedHoverPopovers.push(...result.inspectedHoverPopovers)
      violations.push(...result.violations)
    }

    expect(inspectedHoverPopovers).toContain(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
    )
    expect(violations).toEqual([])
  })

  it("catches unsafe initialFocus expressions, empty/undefined callbacks, multi-level hover wrappers, and namespace imports", () => {
    const originalTsx = readFileSync(ACTIVE_SESSIONS_COUNTER_PATH, "utf8")
    const initialFocusRe = /\binitialFocus=\{[^\n]+\}\s*\n?/
    expect(initialFocusRe.test(originalTsx)).toBe(true)

    const regressed = collectHoverPopoverFocusViolations(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
      originalTsx.replace(initialFocusRe, ""),
    )
    expect(regressed.violations).toHaveLength(1)
    expect(regressed.violations[0]).toContain("active-sessions-rail-counter.tsx")
    expect(regressed.violations[0]).toContain("<PopoverContent>")

    const syntheticBad = collectHoverPopoverFocusViolations(
      "synthetic-bad.tsx",
      `
        import * as p from "@base-ui/react/popover"
        import { Popover, PopoverContent, PopoverPopup, PopoverTrigger } from "@/components/ui/popover"
        export function UnsafeHoverValues({ someRef }: { someRef: React.RefObject<HTMLDivElement | null> }) {
          return (
            <>
              <Popover open><PopoverTrigger render={<button onMouseEnter={() => {}} />} /><PopoverContent initialFocus={undefined}>A</PopoverContent></Popover>
              <Popover open><PopoverTrigger render={<button onMouseEnter={() => {}} />} /><PopoverContent initialFocus={(true as const)}>B</PopoverContent></Popover>
              <Popover open><PopoverTrigger render={<button onMouseEnter={() => {}} />} /><PopoverContent initialFocus={someRef}>C</PopoverContent></Popover>
              <Popover open><PopoverTrigger render={<button onMouseEnter={() => {}} />} /><PopoverContent initialFocus={() => undefined}>D</PopoverContent></Popover>
              <Popover open><PopoverTrigger render={<button onMouseEnter={() => {}} />} /><PopoverContent initialFocus={() => {}}>E</PopoverContent></Popover>
            </>
          )
        }
        export function MultiLevelWrapperAndNamespace() {
          return (
            <div onPointerEnter={() => {}}>
              <span><p.Popover.Root open><p.Popover.Trigger /><p.Popover.Popup initialFocus={() => true}>F</p.Popover.Popup></p.Popover.Root></span>
            </div>
          )
        }
        export function ControlledOpenOnHover() {
          return <Popover open><PopoverTrigger openOnHover /><PopoverPopup initialFocus={() => { return true }}>G</PopoverPopup></Popover>
        }
      `,
    )
    expect(syntheticBad.violations).toHaveLength(7)

    const syntheticGood = collectHoverPopoverFocusViolations(
      "synthetic-good.tsx",
      `
        import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
        export function NativeUncontrolledHover() {
          return <Popover><PopoverTrigger openOnHover delay={150} /><PopoverContent>Base UI hover</PopoverContent></Popover>
        }
        export function ControlledOpenOnHoverExplicitFalse() {
          return <Popover open><PopoverTrigger openOnHover={false} /><PopoverContent>Not hover</PopoverContent></Popover>
        }
        export function ClickPopoverWithInnerRowHover() {
          return <Popover><PopoverTrigger /><PopoverContent><div onPointerEnter={() => {}}>Row</div></PopoverContent></Popover>
        }
      `,
    )
    expect(syntheticGood.violations).toEqual([])
  })
})
