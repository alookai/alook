import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import { describe, expect, it } from "vitest"

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const TECHNOSTALGIA_COMMUNITY_CSS_PATH = path.join(SRC_ROOT, "components/brand/technostalgia-community.css")
const ACTIVE_SESSIONS_COUNTER_PATH = path.join(SRC_ROOT, "components/community/shell/rail/active-sessions-rail-counter.tsx")

const POPOVER_MODULES = new Set(["@/components/ui/popover", "@base-ui/react/popover"])
const HOVER_EVENT_ATTRS = new Set(["onPointerEnter", "onMouseEnter"])

// Monotonic ratchet of legacy CSS animation rules lacking prefers-reduced-motion neutralization.
// Keep sorted lexicographically; shrink as legacy rules are updated and never add new entries.
const LEGACY_UNCOVERED_CSS_ANIMATIONS = [
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(2n+4)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(3n+1)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(4n+2)",
  "src/app/globals.css :: .tw-key:not(.tw-return-key):nth-child(7n)",
  "src/components/brand/shipmas.module.css :: .snowFlake",
  'src/components/community/shell/inbox/community-inbox-popover.module.css :: .preview [data-slot="inbox-card-messages"]',
] as const

interface CssDeclaration {
  property: string
  value: string
}

interface ParsedCssRule {
  selectors: string[]
  mediaStack: string[]
  declarations: CssDeclaration[]
}

interface ParsedCompound {
  tag: string | null
  classes: Set<string>
  attrs: Map<string, Set<string>>
  pseudoEl: string | null
  pseudoClasses: Set<string>
}

interface HoverPopoverCheckResult {
  inspectedHoverPopovers: string[]
  violations: string[]
}

function listFilesByExtension(dir: string, predicate: (fileName: string) => boolean): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...listFilesByExtension(fullPath, predicate))
      continue
    }
    if (predicate(entry.name)) results.push(fullPath)
  }
  return results.sort()
}

function relFromSrc(filePath: string): string {
  return `src/${path.relative(SRC_ROOT, filePath).replaceAll("\\", "/")}`
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start]
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\\" && i + 1 < text.length) {
      i += 2
      continue
    }
    i += 1
    if (ch === quote) break
  }
  return i
}

function findMatchingDelim(text: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 1
  let i = openIndex + 1
  while (i < text.length && depth > 0) {
    const ch = text[i]
    if (ch === '"' || ch === "'") {
      i = skipQuoted(text, i)
      continue
    }
    if (ch === openChar) depth += 1
    else if (ch === closeChar) depth -= 1
    i += 1
  }
  return i
}

function stripCssComments(css: string): string {
  let out = ""
  for (let i = 0; i < css.length; ) {
    const ch = css[i]!
    if (ch === '"' || ch === "'") {
      const next = skipQuoted(css, i)
      out += css.slice(i, next)
      i = next
      continue
    }
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2)
      out += " "
      i = end === -1 ? css.length : end + 2
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function splitTopLevel(input: string, isBreak: (ch: string) => boolean): string[] {
  const out: string[] = []
  let start = 0
  let parenDepth = 0
  let bracketDepth = 0

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(input, i)
      continue
    }
    if (ch === "(") parenDepth += 1
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1
    else if (ch === "[") bracketDepth += 1
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1
    else if (parenDepth === 0 && bracketDepth === 0 && isBreak(ch)) {
      const part = input.slice(start, i).trim()
      if (part) out.push(part)
      start = i + 1
    }
    i += 1
  }
  const tail = input.slice(start).trim()
  if (tail) out.push(tail)
  return out
}

function scanStatementEnd(source: string, start: number): number {
  let parenDepth = 0
  let i = start
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i)
      continue
    }
    if (ch === "(") parenDepth += 1
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1
    else if ((ch === "{" || ch === ";") && parenDepth === 0) break
    i += 1
  }
  return i
}

function parseDeclarations(declBlock: string): CssDeclaration[] {
  const out: CssDeclaration[] = []
  for (const item of splitTopLevel(declBlock, (ch) => ch === ";")) {
    const idx = item.indexOf(":")
    if (idx === -1) continue
    const property = item.slice(0, idx).trim().toLowerCase()
    const value = item.slice(idx + 1).trim()
    if (property) out.push({ property, value })
  }
  return out
}

function walkCssRules(
  css: string,
  mediaStack: string[] = [],
  parentSelectors: string[] = [],
  out: ParsedCssRule[] = [],
): ParsedCssRule[] {
  let i = 0
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) i += 1
    if (i >= css.length) break

    const endIdx = scanStatementEnd(css, i)
    const header = css.slice(i, endIdx).trim()
    if (endIdx >= css.length) break
    if (css[endIdx] === ";") {
      i = endIdx + 1
      continue
    }

    const blockEnd = findMatchingDelim(css, endIdx, "{", "}")
    const body = css.slice(endIdx + 1, blockEnd - 1)
    i = blockEnd
    if (!header) continue

    if (header.startsWith("@")) {
      if (/^@media\b/i.test(header)) {
        walkCssRules(body, [...mediaStack, header], parentSelectors, out)
      } else if (!/^@(?:(?:-webkit-)?keyframes|font-face|property)\b/i.test(header)) {
        walkCssRules(body, mediaStack, parentSelectors, out)
      }
      continue
    }

    const selectors = splitTopLevel(header, (ch) => ch === ",")
    const effectiveSelectors = parentSelectors.length === 0
      ? selectors
      : parentSelectors.flatMap((ps) =>
          selectors.map((cs) => (cs.includes("&") ? cs.replaceAll("&", ps) : `${ps} ${cs}`)),
        )

    let j = 0
    let declBuf = ""
    let nestedBuf = ""
    while (j < body.length) {
      const stmtEnd = scanStatementEnd(body, j)
      if (stmtEnd < body.length && body[stmtEnd] === "{") {
        const nestedEnd = findMatchingDelim(body, stmtEnd, "{", "}")
        nestedBuf += `${body.slice(j, nestedEnd)}\n`
        j = nestedEnd
      } else {
        declBuf += `${body.slice(j, stmtEnd)};`
        j = stmtEnd + 1
      }
    }

    out.push({ selectors: effectiveSelectors, mediaStack, declarations: parseDeclarations(declBuf) })
    if (nestedBuf.trim()) walkCssRules(nestedBuf, mediaStack, effectiveSelectors, out)
  }

  return out
}

function expandFunctionalSelectors(selector: string): string[] {
  const match = /:(?:is|where|global)\(/.exec(selector)
  if (!match) return [selector.trim()]
  const openParen = match.index + match[0].length - 1
  const closeEnd = findMatchingDelim(selector, openParen, "(", ")")
  const inner = selector.slice(openParen + 1, closeEnd - 1)
  const prefix = selector.slice(0, match.index)
  const suffix = selector.slice(closeEnd)
  return splitTopLevel(inner, (ch) => ch === ",").flatMap((alt) =>
    expandFunctionalSelectors(`${prefix}${alt.trim()}${suffix}`),
  )
}

function splitCompounds(selector: string): string[] {
  return splitTopLevel(selector, (ch) => /\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")
}

function parseCompound(compound: string): ParsedCompound {
  let pseudoEl: string | null = null
  const rest = compound.replace(/::[a-z-]+/gi, (m) => {
    pseudoEl = m.toLowerCase()
    return ""
  })

  const classes = new Set<string>()
  const attrs = new Map<string, Set<string>>()
  const pseudoClasses = new Set<string>()
  let tag: string | null = null
  let i = 0

  const tagMatch = /^[a-zA-Z*][a-zA-Z0-9-]*/.exec(rest)
  if (tagMatch) {
    tag = tagMatch[0].toLowerCase()
    i = tagMatch[0].length
  }

  while (i < rest.length) {
    const ch = rest[i]!
    if (ch === ".") {
      const clsMatch = /^\.([a-zA-Z0-9_-]+)/.exec(rest.slice(i))
      if (clsMatch) {
        classes.add(clsMatch[1]!)
        i += clsMatch[0].length
        continue
      }
    } else if (ch === "[") {
      const closeEnd = findMatchingDelim(rest, i, "[", "]")
      const attrMatch = /^([a-zA-Z0-9_-]+)(?:\s*([~|^$*]?=)\s*(.*))?$/.exec(rest.slice(i + 1, closeEnd - 1).trim())
      if (attrMatch) {
        const name = attrMatch[1]!.toLowerCase()
        const val = attrMatch[3] ? attrMatch[3].trim().replace(/^["']|["']$/g, "") : null
        if (!attrs.has(name)) attrs.set(name, new Set())
        if (val !== null) attrs.get(name)!.add(`${attrMatch[2] ?? ""}${val}`)
      }
      i = closeEnd
      continue
    } else if (ch === ":") {
      const start = i
      i += 1
      while (i < rest.length && /[a-zA-Z0-9_-]/.test(rest[i]!)) i += 1
      if (rest[i] === "(") i = findMatchingDelim(rest, i, "(", ")")
      pseudoClasses.add(rest.slice(start, i).replace(/\s+/g, " ").toLowerCase())
      continue
    }
    i += 1
  }

  return { tag, classes, attrs, pseudoEl, pseudoClasses }
}

function compoundSubsumes(reducer: ParsedCompound, target: ParsedCompound): boolean {
  if (reducer.pseudoEl !== target.pseudoEl) return false
  if (reducer.tag && reducer.tag !== "*" && reducer.tag !== target.tag) return false
  for (const cls of reducer.classes) {
    if (!target.classes.has(cls)) return false
  }
  for (const [name, vals] of reducer.attrs) {
    const targetVals = target.attrs.get(name)
    if (!targetVals) return false
    for (const val of vals) {
      if (!targetVals.has(val)) return false
    }
  }
  for (const pc of reducer.pseudoClasses) {
    if (!target.pseudoClasses.has(pc)) return false
  }
  return true
}

function singleSelectorSubsumes(reducerSelector: string, targetSelector: string): boolean {
  const rComps = splitCompounds(reducerSelector).map(parseCompound)
  const tComps = splitCompounds(targetSelector).map(parseCompound)
  if (rComps.length === 0 || tComps.length === 0 || rComps.length > tComps.length) return false
  if (!compoundSubsumes(rComps[rComps.length - 1]!, tComps[tComps.length - 1]!)) return false

  let ti = tComps.length - 2
  for (let ri = rComps.length - 2; ri >= 0; ri -= 1) {
    while (ti >= 0 && !compoundSubsumes(rComps[ri]!, tComps[ti]!)) ti -= 1
    if (ti < 0) return false
    ti -= 1
  }
  return true
}

function collectUncoveredCssAnimations(fileLabel: string, cssText: string): {
  animatedRuleCount: number
  uncovered: string[]
} {
  const rules = walkCssRules(stripCssComments(cssText))
  const expandedReducers: string[] = []
  const animatedSelectors: string[] = []

  for (const rule of rules) {
    const isReduced = rule.mediaStack.some((m) => /prefers-reduced-motion\s*:\s*reduce/i.test(m))
    const isNoPreference = rule.mediaStack.some((m) => /prefers-reduced-motion\s*:\s*no-preference/i.test(m))

    for (const decl of rule.declarations) {
      const normalized = decl.value.replace(/\s*!important\s*$/i, "").trim().toLowerCase()
      if (isReduced) {
        const neutralizes =
          ((decl.property === "animation" || decl.property === "animation-name")
            && (normalized === "none" || /^alook-reduced-fade-(?:in|out)\b/.test(normalized)))
          || (decl.property === "display" && normalized === "none")
          || (decl.property === "animation-duration" && /^0m?s$/.test(normalized))
        if (neutralizes) {
          for (const sel of rule.selectors) expandedReducers.push(...expandFunctionalSelectors(sel))
        }
      } else if (!isNoPreference && (decl.property === "animation" || decl.property === "animation-name")) {
        if (normalized !== "none" && normalized !== "initial" && normalized !== "unset" && normalized !== "revert") {
          for (const sel of rule.selectors) animatedSelectors.push(sel.replace(/\s+/g, " ").trim())
        }
      }
    }
  }

  const uncovered = animatedSelectors
    .filter((sel) =>
      !expandFunctionalSelectors(sel).every((tAlt) =>
        expandedReducers.some((rAlt) => singleSelectorSubsumes(rAlt, tAlt)),
      ),
    )
    .map((sel) => `${fileLabel} :: ${sel}`)

  return { animatedRuleCount: animatedSelectors.length, uncovered }
}

function getJsxAttribute(attributes: ts.JsxAttributes, name: string): ts.JsxAttribute | undefined {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === name) return prop
  }
  return undefined
}

function isExplicitNonTrueInitialFocus(attr: ts.JsxAttribute | undefined): boolean {
  if (!attr?.initializer) return false
  if (ts.isJsxExpression(attr.initializer)) {
    const expr = attr.initializer.expression
    return Boolean(expr && expr.kind !== ts.SyntaxKind.TrueKeyword)
  }
  return true
}

function getJsxTagParts(tagName: ts.JsxTagNameExpression): { object: string | null; member: string } | null {
  if (ts.isIdentifier(tagName)) return { object: null, member: tagName.text }
  if (ts.isPropertyAccessExpression(tagName) && ts.isIdentifier(tagName.expression)) {
    return { object: tagName.expression.text, member: tagName.name.text }
  }
  return null
}

function collectHoverPopoverFocusViolations(fileLabel: string, sourceText: string): HoverPopoverCheckResult {
  const kind = fileLabel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, kind)

  const rootTags = new Set<string>()
  const triggerTags = new Set<string>()
  const popupTags = new Set<string>()
  const primitiveNamespaces = new Set<string>()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    if (!POPOVER_MODULES.has(stmt.moduleSpecifier.text)) continue
    const bindings = stmt.importClause?.namedBindings
    if (!bindings) continue

    if (ts.isNamedImports(bindings)) {
      for (const spec of bindings.elements) {
        const imported = spec.propertyName?.text ?? spec.name.text
        const local = spec.name.text
        if (stmt.moduleSpecifier.text === "@base-ui/react/popover" && imported === "Popover") {
          primitiveNamespaces.add(local)
        } else if (imported === "Popover") rootTags.add(local)
        else if (imported === "PopoverTrigger") triggerTags.add(local)
        else if (imported === "PopoverContent" || imported === "PopoverPopup") popupTags.add(local)
      }
    } else if (ts.isNamespaceImport(bindings) && stmt.moduleSpecifier.text === "@base-ui/react/popover") {
      primitiveNamespaces.add(bindings.name.text)
    }
  }

  if (rootTags.size === 0 && primitiveNamespaces.size === 0) {
    return { inspectedHoverPopovers: [], violations: [] }
  }

  const matchesTag = (tag: ts.JsxTagNameExpression, names: Set<string>, primitiveMember: string): boolean => {
    const parts = getJsxTagParts(tag)
    if (!parts) return false
    return (parts.object === null && names.has(parts.member))
      || (parts.object !== null && primitiveNamespaces.has(parts.object) && parts.member === primitiveMember)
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

      if (isControlled) {
        let parent: ts.Node | undefined = node.parent
        while (parent && ts.isJsxExpression(parent)) parent = parent.parent
        if (parent && ts.isJsxElement(parent) && hasHoverAttr(parent.openingElement.attributes)) {
          hasManualHover = true
        }
      }

      const inspectTagElement = (tag: ts.JsxTagNameExpression, attributes: ts.JsxAttributes, insidePopupBody: boolean): boolean => {
        if (matchesTag(tag, popupTags, "Popup")) {
          if (hasHoverAttr(attributes)) hasManualHover = true
          popups.push({
            tag: tag.getText(sf),
            line: sf.getLineAndCharacterOfPosition(tag.getStart(sf)).line + 1,
            initialFocusAttr: getJsxAttribute(attributes, "initialFocus"),
          })
          return true
        }
        if (!insidePopupBody) {
          if (matchesTag(tag, triggerTags, "Trigger") && getJsxAttribute(attributes, "openOnHover")) {
            hasOpenOnHover = true
          }
          if (hasHoverAttr(attributes)) hasManualHover = true
          ts.forEachChild(attributes, (child) => walkSubtree(child, false))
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
          if (!isExplicitNonTrueInitialFocus(popup.initialFocusAttr)) {
            violations.push(
              `${fileLabel}:${popup.line} <${popup.tag}> in hover-triggered <Popover> must pass explicit non-true initialFocus (e.g. initialFocus={false} or an openType predicate) to prevent hover focus hijacking`,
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

describe("Reduced-motion CSS & hover-triggered Popover focus contracts", () => {
  it("enforces prefers-reduced-motion coverage across all src/web/src CSS animations with a monotonic legacy ratchet", () => {
    const sortedAllowlist = [...LEGACY_UNCOVERED_CSS_ANIMATIONS].sort((a, b) => a.localeCompare(b))
    expect([...LEGACY_UNCOVERED_CSS_ANIMATIONS]).toEqual(sortedAllowlist)
    expect(new Set(LEGACY_UNCOVERED_CSS_ANIMATIONS).size).toBe(LEGACY_UNCOVERED_CSS_ANIMATIONS.length)

    const cssFiles = listFilesByExtension(SRC_ROOT, (name) => name.endsWith(".css"))
    expect(cssFiles.length).toBeGreaterThanOrEqual(50)

    let totalAnimatedRules = 0
    const actualUncovered: string[] = []
    for (const filePath of cssFiles) {
      const { animatedRuleCount, uncovered } = collectUncoveredCssAnimations(
        relFromSrc(filePath),
        readFileSync(filePath, "utf8"),
      )
      totalAnimatedRules += animatedRuleCount
      actualUncovered.push(...uncovered)
    }
    expect(totalAnimatedRules).toBeGreaterThanOrEqual(80)

    const actualSet = new Set(actualUncovered)
    const allowlistSet = new Set<string>(LEGACY_UNCOVERED_CSS_ANIMATIONS)
    const newViolations = [...actualSet].filter((entry) => !allowlistSet.has(entry)).sort()
    const staleAllowlistEntries = LEGACY_UNCOVERED_CSS_ANIMATIONS.filter((entry) => !actualSet.has(entry))

    expect(
      newViolations,
      "New CSS animation(s) missing a matching @media (prefers-reduced-motion: reduce) neutralization rule",
    ).toEqual([])
    expect(
      staleAllowlistEntries,
      "Legacy CSS animation(s) were fixed or removed — shrink LEGACY_UNCOVERED_CSS_ANIMATIONS",
    ).toEqual([])
  })

  it("catches removing active-sessions reduced-motion coverage and rejects inaccurate reduced-motion selectors", () => {
    const originalCss = readFileSync(TECHNOSTALGIA_COMMUNITY_CSS_PATH, "utf8")
    const targetLine = '  [data-slot="active-sessions-dot-matrix"][data-energized="true"],\n'
    expect(originalCss).toContain(targetLine)

    const regressed = collectUncoveredCssAnimations(
      "src/components/brand/technostalgia-community.css",
      originalCss.replace(targetLine, ""),
    )
    expect(regressed.uncovered).toEqual([
      'src/components/brand/technostalgia-community.css :: [data-slot="active-sessions-dot-matrix"][data-energized="true"]',
    ])

    const syntheticBad = collectUncoveredCssAnimations(
      "synthetic-bad.css",
      `
        .badge::before { animation: pulse 1.2s infinite; }
        .card { animation: drift 3s ease-in-out infinite; }
        .pill { animation-name: bounce; }
        @media (prefers-reduced-motion: reduce) {
          .badge { animation: none; }
          .card:hover { animation: none; }
          .pill:not(.active) { animation: none; }
        }
      `,
    )
    expect(syntheticBad.uncovered).toEqual([
      "synthetic-bad.css :: .badge::before",
      "synthetic-bad.css :: .card",
      "synthetic-bad.css :: .pill",
    ])

    const syntheticGood = collectUncoveredCssAnimations(
      "synthetic-good.css",
      `
        .host:hover .bot { animation: peek 400ms ease-out; }
        [data-slot="dot"] circle[data-phase="halo"] { animation: halo 600ms both; }
        .spark { animation: rise 2s infinite; }
        @media (prefers-reduced-motion: no-preference) {
          .opt-in { animation: sway 300ms ease-in-out; }
        }
        @media (prefers-reduced-motion: reduce) {
          .bot { animation: none; }
          [data-slot="dot"] circle[data-phase] { animation: none !important; }
          .spark { display: none; }
        }
      `,
    )
    expect(syntheticGood.uncovered).toEqual([])
  })

  it("requires every hover-triggered <Popover> popup across src/web/src to explicitly declare non-true initialFocus", () => {
    const sourceFiles = listFilesByExtension(
      SRC_ROOT,
      (name) => /\.(?:ts|tsx)$/.test(name) && !/\.(?:test|spec|stories)\.(?:ts|tsx)$/.test(name),
    )
    const inspectedHoverPopovers: string[] = []
    const violations: string[] = []

    for (const filePath of sourceFiles) {
      const rel = relFromSrc(filePath)
      if (rel === "src/components/ui/popover.tsx") continue
      const text = readFileSync(filePath, "utf8")
      if (!text.includes("Popover")) continue

      const result = collectHoverPopoverFocusViolations(rel, text)
      inspectedHoverPopovers.push(...result.inspectedHoverPopovers)
      violations.push(...result.violations)
    }

    expect(inspectedHoverPopovers).toContain(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
    )
    expect(violations).toEqual([])
  })

  it("catches removing initialFocus from active-sessions-rail-counter and handles hover vs native openOnHover accurately", () => {
    const originalTsx = readFileSync(ACTIVE_SESSIONS_COUNTER_PATH, "utf8")
    const targetProp = '        initialFocus={pinned ? (openType) => openType === "keyboard" : false}\n'
    expect(originalTsx).toContain(targetProp)

    const regressed = collectHoverPopoverFocusViolations(
      "src/components/community/shell/rail/active-sessions-rail-counter.tsx",
      originalTsx.replace(targetProp, ""),
    )
    expect(regressed.violations).toHaveLength(1)
    expect(regressed.violations[0]).toContain("active-sessions-rail-counter.tsx")
    expect(regressed.violations[0]).toContain("<PopoverContent>")

    const syntheticBad = collectHoverPopoverFocusViolations(
      "synthetic-bad.tsx",
      `
        import { Popover, PopoverContent, PopoverPopup, PopoverTrigger } from "@/components/ui/popover"
        export function ManualMouseHover() {
          return (
            <Popover open={true}>
              <PopoverTrigger render={<button onMouseEnter={() => {}} />} />
              <PopoverContent>Preview</PopoverContent>
            </Popover>
          )
        }
        export function WrapperHoverWithTrueInitialFocus() {
          return (
            <div onPointerEnter={() => {}}>
              <Popover open={true}>
                <PopoverTrigger />
                <PopoverPopup initialFocus={true}>Preview</PopoverPopup>
              </Popover>
            </div>
          )
        }
        export function ControlledOpenOnHover() {
          return (
            <Popover open={true}>
              <PopoverTrigger openOnHover />
              <PopoverContent>Preview</PopoverContent>
            </Popover>
          )
        }
      `,
    )
    expect(syntheticBad.violations).toHaveLength(3)

    const syntheticGood = collectHoverPopoverFocusViolations(
      "synthetic-good.tsx",
      `
        import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
        export function NativeUncontrolledHover() {
          return (
            <Popover>
              <PopoverTrigger openOnHover delay={150} />
              <PopoverContent>Base UI disables FloatingFocusManager on trigger-hover</PopoverContent>
            </Popover>
          )
        }
        export function ClickPopoverWithInnerRowHover() {
          return (
            <Popover>
              <PopoverTrigger />
              <PopoverContent>
                <div onPointerEnter={() => {}}>Row preview</div>
              </PopoverContent>
            </Popover>
          )
        }
      `,
    )
    expect(syntheticGood.violations).toEqual([])
  })
})
