import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findConstInit,
  parseTs,
  parseTsFixture,
  resolveRelativeModule,
  SRC_ROOT,
  unwrapTsExpression,
  walkProductionTs,
} from "./ts-scan-utils"

type GuardedPrimitive = "TabsList" | "SelectTrigger"

interface SpecificityViolation {
  file: string
  line: number
  component: GuardedPrimitive
  token: string
}

const PRIMITIVE_SOURCES: Record<GuardedPrimitive, string> = {
  TabsList: "components/ui/tabs.tsx",
  SelectTrigger: "components/ui/select.tsx",
}

function splitVariantAndUtility(token: string): { variants: string[]; utility: string } {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < token.length; i += 1) {
    const ch = token[i]
    if (ch === "[") depth += 1
    else if (ch === "]") depth = Math.max(0, depth - 1)
    else if (ch === ":" && depth === 0) {
      parts.push(token.slice(start, i))
      start = i + 1
    }
  }
  const utility = token.slice(start).replace(/^!/, "").replace(/!$/, "")
  return { variants: parts, utility }
}

function isDisallowedHeightToken(component: GuardedPrimitive, rawToken: string): boolean {
  const token = rawToken.trim()
  if (!token) return false
  const { variants, utility } = splitVariantAndUtility(token)
  if (!/^h-/.test(utility)) return false
  if (component === "TabsList") {
    return !variants.some(
      (variant) =>
        variant === "group-data-horizontal/tabs"
        || variant === "group-data-vertical/tabs"
        || /^data-\[orientation=(?:horizontal|vertical)\]$/.test(variant),
    )
  }
  return !variants.some(
    (variant) => variant === "data-[size=sm]" || variant === "data-[size=default]",
  )
}

function resolveImportedConst(
  importerRel: string,
  identName: string,
  sf: ts.SourceFile,
): { init: ts.Expression; file: string } | null {
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings || !ts.isNamedImports(bindings)) continue
    for (const element of bindings.elements) {
      if (element.name.text !== identName) continue
      const exportedName = element.propertyName ? element.propertyName.text : element.name.text
      const targetRel = resolveRelativeModule(importerRel, stmt.moduleSpecifier.text)
      if (!targetRel) return null
      const targetSf = parseTs(targetRel)
      for (const targetStmt of targetSf.statements) {
        if (!ts.isVariableStatement(targetStmt)) continue
        for (const decl of targetStmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === exportedName && decl.initializer) {
            return { init: decl.initializer, file: targetRel }
          }
        }
      }
    }
  }
  return null
}

function extractClassStrings(
  node: ts.Node,
  fileRel: string,
  visited = new Set<string>(),
  out: string[] = [],
): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text)
    return out
  }
  if (ts.isTemplateExpression(node)) {
    out.push(node.head.text)
    for (const span of node.templateSpans) {
      extractClassStrings(span.expression, fileRel, visited, out)
      out.push(span.literal.text)
    }
    return out
  }
  if (ts.isJsxExpression(node) && node.expression) {
    return extractClassStrings(node.expression, fileRel, visited, out)
  }
  if (ts.isExpression(node)) {
    const unwrapped = unwrapTsExpression(node)
    if (unwrapped !== node) return extractClassStrings(unwrapped, fileRel, visited, out)
  }
  if (ts.isConditionalExpression(node)) {
    extractClassStrings(node.whenTrue, fileRel, visited, out)
    extractClassStrings(node.whenFalse, fileRel, visited, out)
    return out
  }
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
      extractClassStrings(node.right, fileRel, visited, out)
      return out
    }
    extractClassStrings(node.left, fileRel, visited, out)
    extractClassStrings(node.right, fileRel, visited, out)
    return out
  }
  if (ts.isCallExpression(node)) {
    const callee = ts.isIdentifier(node.expression) ? node.expression.text : ""
    if (callee === "cn" || callee === "clsx" || callee === "twMerge") {
      for (const arg of node.arguments) extractClassStrings(arg, fileRel, visited, out)
    }
    return out
  }
  if (ts.isIdentifier(node)) {
    const key = `${fileRel}:${node.text}`
    if (visited.has(key)) return out
    visited.add(key)
    const local = findConstInit(node.text, node)
    if (local && !local.destructuredProp) {
      extractClassStrings(local.init, fileRel, visited, out)
      return out
    }
    if (fileRel) {
      const imported = resolveImportedConst(fileRel, node.text, node.getSourceFile())
      if (imported) extractClassStrings(imported.init, imported.file, visited, out)
    }
  }
  return out
}

function getJsxAttribute(attrs: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attrs.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) {
      return prop
    }
  }
  return undefined
}

function collectPrimitiveBindings(sf: ts.SourceFile, fileRel: string): Map<string, GuardedPrimitive> {
  const bindings = new Map<string, GuardedPrimitive>()
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const spec = stmt.moduleSpecifier.text
    const resolved = fileRel ? resolveRelativeModule(fileRel, spec) : null
    const named = stmt.importClause?.namedBindings
    if (!named || !ts.isNamedImports(named)) continue
    for (const el of named.elements) {
      const imported = el.propertyName ? el.propertyName.text : el.name.text
      if (imported !== "TabsList" && imported !== "SelectTrigger") continue
      const expectedTarget = PRIMITIVE_SOURCES[imported]
      const matchesSource = resolved === expectedTarget
        || (!fileRel && (spec === "@/components/ui/tabs" || spec === "@/components/ui/select"))
      if (matchesSource) bindings.set(el.name.text, imported)
    }
  }

  // Also detect local thin wrapper components in the same file forwarding props.className -> <TabsList> / <SelectTrigger>.
  const findWrappers = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      let wrapped: GuardedPrimitive | null = null
      const walkBody = (inner: ts.Node): void => {
        if (wrapped) return
        if (
          (ts.isJsxOpeningElement(inner) || ts.isJsxSelfClosingElement(inner))
          && ts.isIdentifier(inner.tagName)
        ) {
          const target = bindings.get(inner.tagName.text)
          if (target) {
            const classAttr = getJsxAttribute(inner.attributes, "className")
            if (classAttr?.initializer && ts.isJsxExpression(classAttr.initializer) && classAttr.initializer.expression) {
              const text = classAttr.initializer.expression.getText(sf)
              if (text === "className" || text.endsWith(".className")) wrapped = target
            }
          }
        }
        ts.forEachChild(inner, walkBody)
      }
      walkBody(node.body)
      if (wrapped) bindings.set(node.name.text, wrapped)
    }
    ts.forEachChild(node, findWrappers)
  }
  findWrappers(sf)
  return bindings
}

function scanSourceForSpecificityDefeats(sf: ts.SourceFile, fileRel: string): SpecificityViolation[] {
  const bindings = collectPrimitiveBindings(sf, fileRel)
  if (bindings.size === 0) return []
  const violations: SpecificityViolation[] = []
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))
      && ts.isIdentifier(node.tagName)
    ) {
      const primitive = bindings.get(node.tagName.text)
      if (primitive) {
        const classAttr = getJsxAttribute(node.attributes, "className")
        if (classAttr?.initializer) {
          const literals = extractClassStrings(classAttr.initializer, fileRel)
          for (const literal of literals) {
            for (const token of literal.split(/\s+/)) {
              if (isDisallowedHeightToken(primitive, token)) {
                const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
                violations.push({ file: fileRel || sf.fileName, line, component: primitive, token })
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return violations
}

describe("Tailwind variant specificity contract for TabsList and SelectTrigger", () => {
  it("stays coupled to the variant-prefixed height classes in TabsList and SelectTrigger", () => {
    const tabsText = parseTs("components/ui/tabs.tsx").getFullText()
    const selectText = parseTs("components/ui/select.tsx").getFullText()
    expect(tabsText).toContain("group-data-horizontal/tabs:h-8")
    expect(tabsText).toContain("group-data-horizontal/tabs:h-7")
    expect(selectText).toContain("data-[size=default]:h-8")
    expect(selectText).toContain("data-[size=sm]:h-7")
  })

  it("forbids plain unprefixed h-* height overrides on every production TabsList and SelectTrigger", () => {
    const violations: SpecificityViolation[] = []
    for (const fileRel of walkProductionTs(SRC_ROOT)) {
      if (fileRel === "components/ui/tabs.tsx" || fileRel === "components/ui/select.tsx") continue
      violations.push(...scanSourceForSpecificityDefeats(parseTs(fileRel), fileRel))
    }
    expect(violations).toEqual([])
  })

  it("catches synthetic plain and responsive h-* overrides across direct, const, and wrapper call sites", () => {
    const badFixture = parseTsFixture(`
      import { TabsList as MyTabsList } from "@/components/ui/tabs"
      import { SelectTrigger } from "@/components/ui/select"

      const CONTROL = "h-11 sm:h-8"
      function FieldSelect(props: { className: string }) {
        return <SelectTrigger className={props.className} />
      }

      export function Demo() {
        return (
          <>
            <MyTabsList className="h-auto w-fit" />
            <MyTabsList className="sm:h-9" />
            <SelectTrigger size="sm" className="h-8 w-full" />
            <FieldSelect className={\`\${CONTROL} w-full\`} />
          </>
        )
      }
    `, "bad-fixture.tsx")

    expect(scanSourceForSpecificityDefeats(badFixture, "").map((v) => `${v.component}:${v.token}`)).toEqual([
      "TabsList:h-auto",
      "TabsList:sm:h-9",
      "SelectTrigger:h-8",
      "SelectTrigger:h-11",
      "SelectTrigger:sm:h-8",
    ])

    const goodFixture = parseTsFixture(`
      import { TabsList } from "@/components/ui/tabs"
      import { SelectTrigger } from "@/components/ui/select"

      export function Good() {
        return (
          <>
            <TabsList className="w-fit group-data-horizontal/tabs:h-auto sm:group-data-horizontal/tabs:h-9" />
            <SelectTrigger size="sm" className="min-h-9 w-full data-[size=sm]:h-8 sm:data-[size=sm]:h-7" />
          </>
        )
      }
    `, "good-fixture.tsx")

    expect(scanSourceForSpecificityDefeats(goodFixture, "")).toEqual([])
  })
})
