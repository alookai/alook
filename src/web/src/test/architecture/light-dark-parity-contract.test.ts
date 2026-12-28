import { readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findClose,
  listCssFiles,
  parseCssDecls,
  splitTopLevel,
  stripCssComments,
  stripNotPseudos,
} from "./css-scan-utils"

const webRoot = resolve(import.meta.dirname, "../../..")

const GUARDED_UI_PRIMITIVES = [
  "src/components/ui/button.tsx",
  "src/components/ui/badge.tsx",
  "src/components/ui/input.tsx",
  "src/components/ui/select.tsx",
] as const

const GUARDED_THEME_STYLESHEETS = [
  "src/app/globals.css",
  "src/app/community-globals.css",
  "src/app/community-preview.css",
  "src/components/brand/technostalgia.css",
  "src/components/brand/technostalgia-community.css",
] as const

const FORBIDDEN_PRIMITIVE_DARK_TOKEN_RE = /^dark:(?:border-|bg-|hover:|disabled:bg-)/

const DARK_SELECTOR_RE = new RegExp(
  [
    String.raw`(?:^|[\s>+~:(,])\.dark(?=$|[\s>+~:.#[,)])`,
    String.raw`data-(?:tn|theme|color|tn-page)-mode="dark"`,
  ].join("|"),
)

const BORDER_WIDTH_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block))?-width$/
const BORDER_SHORTHAND_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block))?$/
const BORDER_VAR_PROP_RE = new RegExp(
  "^border(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?(?:-color)?$",
)
const BORDER_STRIP_VALUE_RE = /^(?:0(?:px|rem|em)?|none)(?:\s+!important)?$/i
const TRANSPARENT_COLOR_RE = new RegExp(
  [
    String.raw`^(?:transparent|none)$`,
    String.raw`^rgba?\([^)]*\/\s*0+(?:\.0+)?%?\s*\)$`,
    String.raw`^rgba?\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*0+(?:\.0+)?%?\s*\)$`,
  ].join("|"),
  "i",
)
const ZERO_LEN_RE = /^0(?:\.0+)?(?:px|rem|em)?$/i
const LENGTH_OR_VAR_RE = /^(?:-?(?:\d+\.?\d*|\.\d+)(?:px|rem|em)|0|var\(.+\))$/i

type PrimitiveViolation = {
  file: string
  line: number
  token: string
}

type CssDarkGeometryViolation = {
  file: string
  selector: string
  property: string
  value: string
}

function collectPrimitiveDarkOverrideViolations(fileLabel: string, sourceText: string): PrimitiveViolation[] {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const violations: PrimitiveViolation[] = []

  const inspectText = (text: string, node: ts.Node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
    for (const token of text.split(/\s+/)) {
      if (!token) continue
      if (FORBIDDEN_PRIMITIVE_DARK_TOKEN_RE.test(token)) {
        violations.push({ file: fileLabel, line, token })
      }
    }
  }

  const visit = (node: ts.Node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      inspectText(node.text, node)
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

type ParsedCssBlock = {
  selectors: string[]
  declarations: Array<{ property: string; value: string }>
}

function walkCssBlocks(css: string, parentSelectors: string[] = [], out: ParsedCssBlock[] = []): ParsedCssBlock[] {
  let i = 0
  const n = css.length

  while (i < n) {
    while (i < n && /\s/.test(css[i]!)) i += 1
    if (i >= n) break

    const headerStart = i
    let parenDepth = 0
    let quote: string | null = null
    while (i < n) {
      const ch = css[i]!
      if (quote) {
        if (ch === "\\" && i + 1 < n) i += 2
        else {
          if (ch === quote) quote = null
          i += 1
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i += 1
        continue
      }
      if (ch === "(") parenDepth += 1
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1
      else if ((ch === "{" || ch === ";") && parenDepth === 0) break
      i += 1
    }

    const header = css.slice(headerStart, i).trim()
    if (i >= n) break
    if (css[i] === ";") {
      i += 1
      continue
    }

    const bodyStart = i + 1
    let braceDepth = 1
    i += 1
    quote = null
    while (i < n && braceDepth > 0) {
      const ch = css[i]!
      if (quote) {
        if (ch === "\\" && i + 1 < n) i += 2
        else {
          if (ch === quote) quote = null
          i += 1
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
        i += 1
        continue
      }
      if (ch === "{") braceDepth += 1
      else if (ch === "}") braceDepth -= 1
      i += 1
    }

    const body = css.slice(bodyStart, i - 1)
    if (header.startsWith("@")) {
      if (!/^@(?:keyframes|font-face|property)\b/i.test(header)) {
        walkCssBlocks(body, parentSelectors, out)
      }
      continue
    }

    const selectors = splitTopLevel(header, ",")
    const effectiveSelectors =
      parentSelectors.length === 0
        ? selectors
        : parentSelectors.flatMap((ps) =>
            selectors.map((cs) => (cs.includes("&") ? cs.replace(/&/g, ps) : `${ps} ${cs}`)),
          )

    let j = 0
    const bodyLen = body.length
    let declBuf = ""
    let nestedBuf = ""
    while (j < bodyLen) {
      const stmtStart = j
      let np = 0
      let nq: string | null = null
      while (j < bodyLen) {
        const ch = body[j]!
        if (nq) {
          if (ch === "\\" && j + 1 < bodyLen) j += 2
          else {
            if (ch === nq) nq = null
            j += 1
          }
          continue
        }
        if (ch === '"' || ch === "'") {
          nq = ch
          j += 1
          continue
        }
        if (ch === "(") np += 1
        else if (ch === ")" && np > 0) np -= 1
        else if ((ch === "{" || ch === ";") && np === 0) break
        j += 1
      }
      if (j < bodyLen && body[j] === "{") {
        let depth = 1
        j += 1
        nq = null
        while (j < bodyLen && depth > 0) {
          const ch = body[j]!
          if (nq) {
            if (ch === "\\" && j + 1 < bodyLen) j += 2
            else {
              if (ch === nq) nq = null
              j += 1
            }
            continue
          }
          if (ch === '"' || ch === "'") {
            nq = ch
            j += 1
            continue
          }
          if (ch === "{") depth += 1
          else if (ch === "}") depth -= 1
          j += 1
        }
        nestedBuf += `${body.slice(stmtStart, j)}\n`
      } else {
        declBuf += `${body.slice(stmtStart, j)};`
        if (j < bodyLen) j += 1
      }
    }

    out.push({
      selectors: effectiveSelectors,
      declarations: parseCssDecls(declBuf).map((d) => ({ property: d.property.toLowerCase(), value: d.rawValue })),
    })
    if (nestedBuf.trim()) {
      walkCssBlocks(nestedBuf, effectiveSelectors, out)
    }
  }

  return out
}

function collectCssDarkGeometryViolations(fileLabel: string, cssText: string): CssDarkGeometryViolation[] {
  const blocks = walkCssBlocks(stripCssComments(cssText))
  const violations: CssDarkGeometryViolation[] = []

  for (const block of blocks) {
    if (block.selectors.length === 0) continue
    const allDarkSelectors = block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))
    if (!allDarkSelectors) continue

    for (const decl of block.declarations) {
      const isForbiddenLineHeight = decl.property === "line-height"
      const isForbiddenBorderWidth = BORDER_WIDTH_PROP_RE.test(decl.property)
      const isForbiddenBorderStrip =
        BORDER_SHORTHAND_PROP_RE.test(decl.property) && BORDER_STRIP_VALUE_RE.test(decl.value)

      if (isForbiddenLineHeight || isForbiddenBorderWidth || isForbiddenBorderStrip) {
        violations.push({
          file: fileLabel,
          selector: block.selectors.join(", ").replace(/\s+/g, " "),
          property: decl.property,
          value: decl.value,
        })
      }
    }
  }

  return violations
}

function splitTopLevelTokens(expr: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < expr.length) {
    while (i < expr.length && /\s/.test(expr[i]!)) i += 1
    if (i >= expr.length) break
    const start = i
    let depth = 0
    while (i < expr.length) {
      const ch = expr[i]!
      if (ch === "(") depth += 1
      else if (ch === ")" && depth > 0) depth -= 1
      else if (/\s/.test(ch) && depth === 0) break
      i += 1
    }
    tokens.push(expr.slice(start, i))
  }
  return tokens
}

function isUniformRingLayer(layer: string, inset: boolean): boolean {
  const tokens = splitTopLevelTokens(layer)
  const hasInset = tokens.some((t) => t.toLowerCase() === "inset")
  if (hasInset !== inset) return false
  for (let i = 0; i + 3 < tokens.length; i += 1) {
    if (
      ZERO_LEN_RE.test(tokens[i]!)
      && ZERO_LEN_RE.test(tokens[i + 1]!)
      && ZERO_LEN_RE.test(tokens[i + 2]!)
      && LENGTH_OR_VAR_RE.test(tokens[i + 3]!)
      && !ZERO_LEN_RE.test(tokens[i + 3]!)
    ) {
      return true
    }
  }
  return false
}

function hasUniformRingLayer(rawValue: string, inset: boolean): boolean {
  const value = rawValue.replace(/\s*!important\s*$/i, "").trim()
  const inspectSegments = (expr: string): boolean => {
    for (const part of splitTopLevel(expr, ",")) {
      const layer = part.trim()
      if (!layer) continue
      if (isUniformRingLayer(layer, inset)) return true
      let idx = 0
      while (idx < layer.length) {
        const varStart = layer.indexOf("var(", idx)
        if (varStart === -1) break
        const close = findClose(layer, varStart + 3, "(", ")")
        const inner = layer.slice(varStart + 4, close - 1)
        const parts = splitTopLevel(inner, ",")
        if (parts.length > 1 && inspectSegments(parts.slice(1).join(","))) {
          return true
        }
        idx = close
      }
    }
    return false
  }
  return inspectSegments(value)
}

function expandSelectorBranches(selector: string): string[] {
  const isIdx = selector.indexOf(":is(")
  if (isIdx === -1) return [selector.replace(/\s+/g, " ").trim()]
  const close = findClose(selector, isIdx + 3, "(", ")")
  const prefix = selector.slice(0, isIdx)
  const suffix = selector.slice(close)
  const inner = selector.slice(isIdx + 4, close - 1)
  return splitTopLevel(inner, ",").flatMap((branch) =>
    expandSelectorBranches(`${prefix}${branch.trim()}${suffix}`),
  )
}

function normalizeParitySubject(selector: string): string {
  return selector
    .replace(/:global\(\s*\[data-tn-mode="dark"\]\s+\.alook-tn:not\(\[data-tn-mode="light"\]\)\s*\)/g, "")
    .replace(/:global\(\s*\.alook-tn\[data-tn-mode="dark"\]\s*\)/g, "")
    .replace(/\[data-tn-mode="dark"\]\s+\.alook-tn:not\(\[data-tn-mode="light"\]\)/g, ".alook-tn")
    .replace(/\.alook-tn\[data-tn-mode="dark"\]/g, ".alook-tn")
    .replace(/:global\(\s*(?:html)?(?:\.dark|\[data-(?:tn|theme|color|tn-page)-mode="dark"\])\s*\)/g, "")
    .replace(/(?:html)?(?:\.dark|\[data-(?:tn|theme|color|tn-page)-mode="dark"\])/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function isSubjectPairedWithLight(subject: string, property: string, lightRingKeys: ReadonlySet<string>): boolean {
  if (lightRingKeys.has(`${subject}::${property}`)) return true
  if (/:focus-visible\b/.test(subject)) {
    const stripped = stripNotPseudos(subject).replace(/\s+/g, " ").trim()
    if (lightRingKeys.has(`${stripped}::${property}`)) return true
  }
  return false
}

function collectDarkOnlyRingViolations(
  fileLabel: string,
  cssText: string,
  inset: boolean,
): CssDarkGeometryViolation[] {
  const blocks = walkCssBlocks(stripCssComments(cssText))
  const lightRingKeys = new Set<string>()
  const violations: CssDarkGeometryViolation[] = []

  for (const block of blocks) {
    if (block.selectors.length === 0) continue
    const isDarkOnly = block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))
    if (isDarkOnly) continue
    for (const decl of block.declarations) {
      if (decl.property !== "box-shadow" && !decl.property.startsWith("--")) continue
      if (!hasUniformRingLayer(decl.value, inset)) continue
      for (const sel of block.selectors) {
        if (DARK_SELECTOR_RE.test(sel)) continue
        for (const branch of expandSelectorBranches(sel)) {
          lightRingKeys.add(`${normalizeParitySubject(branch)}::${decl.property}`)
        }
      }
    }
  }

  for (const block of blocks) {
    if (block.selectors.length === 0) continue
    if (!block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))) continue
    for (const decl of block.declarations) {
      if (decl.property !== "box-shadow" && !decl.property.startsWith("--")) continue
      if (!hasUniformRingLayer(decl.value, inset)) continue
      const subjects = block.selectors.flatMap((sel) =>
        expandSelectorBranches(sel).map((branch) => normalizeParitySubject(branch)),
      )
      const allPairedWithLight =
        subjects.length > 0 && subjects.every((subj) => isSubjectPairedWithLight(subj, decl.property, lightRingKeys))
      if (!allPairedWithLight) {
        violations.push({
          file: fileLabel,
          selector: block.selectors.join(", ").replace(/\s+/g, " "),
          property: decl.property,
          value: decl.value,
        })
      }
    }
  }

  return violations
}

function collectDarkOnlyInsetRingViolations(fileLabel: string, cssText: string): CssDarkGeometryViolation[] {
  return collectDarkOnlyRingViolations(fileLabel, cssText, true)
}

function collectDarkOnlyOuterRingViolations(fileLabel: string, cssText: string): CssDarkGeometryViolation[] {
  return collectDarkOnlyRingViolations(fileLabel, cssText, false)
}

type VarRef = {
  name: string
  fallback: string | null
}

function extractVarRefs(expr: string, out: VarRef[] = []): VarRef[] {
  let idx = 0
  while (idx < expr.length) {
    const varStart = expr.indexOf("var(", idx)
    if (varStart === -1) break
    const close = findClose(expr, varStart + 3, "(", ")")
    const inner = expr.slice(varStart + 4, close - 1)
    const parts = splitTopLevel(inner, ",")
    const name = parts[0]?.trim() ?? ""
    const fallback = parts.length > 1 ? parts.slice(1).join(",").trim() : null
    if (name.startsWith("--")) out.push({ name, fallback })
    if (fallback) extractVarRefs(fallback, out)
    idx = close
  }
  return out
}

function isTransparentColorValue(rawValue: string): boolean {
  const clean = rawValue.replace(/\s*!important\s*$/i, "").trim()
  return TRANSPARENT_COLOR_RE.test(clean)
}

function isTransparentOrUnsetFallback(
  fallback: string | null,
  varDefs: ReadonlyMap<string, { light: string[]; dark: string[] }>,
): boolean {
  if (fallback === null) return true
  if (isTransparentColorValue(fallback)) return true
  const trimmed = fallback.trim()
  if (!trimmed.startsWith("var(") || !trimmed.endsWith(")")) return false
  const inner = trimmed.slice(4, -1)
  const parts = splitTopLevel(inner, ",")
  const name = parts[0]?.trim() ?? ""
  const nestedFallback = parts.length > 1 ? parts.slice(1).join(",").trim() : null
  const defs = varDefs.get(name)
  if (defs && defs.light.length > 0) {
    return defs.light.every((val) => isTransparentColorValue(val))
  }
  return isTransparentOrUnsetFallback(nestedFallback, varDefs)
}

function collectDarkOnlyVarBorderViolations(
  files: ReadonlyArray<{ file: string; css: string }>,
): CssDarkGeometryViolation[] {
  const parsed = files.map(({ file, css }) => ({
    file,
    blocks: walkCssBlocks(stripCssComments(css)),
  }))
  const varDefs = new Map<string, { light: string[]; dark: string[] }>()

  for (const { blocks } of parsed) {
    for (const block of blocks) {
      if (block.selectors.length === 0) continue
      const isDarkOnly = block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))
      for (const decl of block.declarations) {
        if (!decl.property.startsWith("--")) continue
        let entry = varDefs.get(decl.property)
        if (!entry) {
          entry = { light: [], dark: [] }
          varDefs.set(decl.property, entry)
        }
        if (isDarkOnly) entry.dark.push(decl.value)
        else entry.light.push(decl.value)
      }
    }
  }

  const violations: CssDarkGeometryViolation[] = []
  for (const { file, blocks } of parsed) {
    for (const block of blocks) {
      if (block.selectors.length === 0) continue
      if (block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))) continue
      for (const decl of block.declarations) {
        if (!BORDER_VAR_PROP_RE.test(decl.property)) continue
        if (!decl.value.includes("var(")) continue
        for (const ref of extractVarRefs(decl.value)) {
          const defs = varDefs.get(ref.name)
          if (!defs || !defs.dark.some((v) => !isTransparentColorValue(v))) continue
          const lightExplicitTransparent =
            defs.light.length > 0 && defs.light.every((v) => isTransparentColorValue(v))
          const lightUnsetTransparent =
            defs.light.length === 0 && isTransparentOrUnsetFallback(ref.fallback, varDefs)
          if (lightExplicitTransparent || lightUnsetTransparent) {
            violations.push({
              file,
              selector: block.selectors.join(", ").replace(/\s+/g, " "),
              property: decl.property,
              value: decl.value,
            })
            break
          }
        }
      }
    }
  }

  return violations
}

describe("light-vs-dark parity static contracts", () => {
  it("forbids single-sided dark:border-*, dark:bg-*, and dark:hover:* overrides in UI primitives", () => {
    const violations = GUARDED_UI_PRIMITIVES.flatMap((relPath) =>
      collectPrimitiveDarkOverrideViolations(relPath, readFileSync(resolve(webRoot, relPath), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("forbids dark-only line-height, border-width, and border-stripping declarations in global and technostalgia CSS", () => {
    const violations = GUARDED_THEME_STYLESHEETS.flatMap((relPath) =>
      collectCssDarkGeometryViolations(relPath, readFileSync(resolve(webRoot, relPath), "utf8")),
    )
    expect(violations).toEqual([])
  })

  it("catches synthetic primitive dark:* overrides while permitting semantic tokens and aria-invalid dark rings", () => {
    const bad = collectPrimitiveDarkOverrideViolations(
      "synthetic.tsx",
      `
        const x = "border-border bg-background dark:border-input dark:bg-input/30 dark:hover:bg-input/50 dark:disabled:bg-input/80"
        const y = \`hover:bg-muted dark:hover:bg-muted/50\`
      `,
    )
    expect(bad.map((v) => v.token)).toEqual([
      "dark:border-input",
      "dark:bg-input/30",
      "dark:hover:bg-input/50",
      "dark:disabled:bg-input/80",
      "dark:hover:bg-muted/50",
    ])

    const good = collectPrimitiveDarkOverrideViolations(
      "synthetic-good.tsx",
      `
        const ok = "border-control-outline-border bg-control-outline hover:bg-control-outline-hover dark:aria-invalid:border-destructive/50 dark:focus-visible:ring-destructive/40"
      `,
    )
    expect(good).toEqual([])
  })

  it("catches dark-only line-height, border-width, and border: 0 rules while permitting shared Light+Dark rules and dark color overrides", () => {
    const bad = collectCssDarkGeometryViolations(
      "synthetic.css",
      `
        .dark .markdown { line-height: 1.75; }
        .alook-tn[data-tn-mode="dark"] :is(button, a):not([data-variant="ghost"], [data-variant="outline"]),
        [data-tn-mode="dark"] .alook-tn:not([data-tn-mode="light"]) :is(button, a):not([data-variant="ghost"], [data-variant="outline"]) {
          border-width: 0 !important;
        }
        [data-theme-mode="dark"] .panel { border: 0; border-top: none !important; }
      `,
    )
    expect(bad.map((v) => `${v.property}:${v.value}`)).toEqual([
      "line-height:1.75",
      "border-width:0 !important",
      "border:0",
      "border-top:none !important",
    ])

    const good = collectCssDarkGeometryViolations(
      "synthetic-good.css",
      `
        .markdown { line-height: 1.7; }
        .alook-tn button.composer-send,
        .alook-tn[data-tn-mode="dark"] button.composer-send { border-width: 0 !important; }
        .alook-tn[data-tn-mode="dark"] .card { border-color: rgb(255 255 255 / 12%); background: #0f0f10; }
      `,
    )
    expect(good).toEqual([])
  })

  it("forbids dark-only uniform inset pseudo-border box-shadows across all web CSS files", () => {
    const srcDir = resolve(webRoot, "src")
    const violations = listCssFiles(srcDir).flatMap((absPath) =>
      collectDarkOnlyInsetRingViolations(
        relative(webRoot, absPath).replaceAll("\\", "/"),
        readFileSync(absPath, "utf8"),
      ),
    )
    expect(violations).toEqual([])
  })

  it("catches dark-only inset pseudo-border patterns while allowing Light+Dark pairs", () => {
    const bad = collectDarkOnlyInsetRingViolations(
      "synthetic-inset.css",
      `
        .alook-tn .row { box-shadow: inset 0 1.5px 2px rgb(60 45 20 / 12%); }
        .alook-tn[data-tn-mode="dark"] .row {
          box-shadow: inset 0 0 0 1px rgb(var(--tn-neon) / 28%) !important;
        }
        :global(.dark) .tray {
          box-shadow: var(--recessed, inset 0 1px 2px #000, inset 0px 0px 0px 0.5px #fff);
        }
        [data-theme-mode="dark"] .pill {
          box-shadow: 0 2px 4px #000, 0 0 0 1.5px rgb(255 255 255 / 20%) inset;
        }
        .dark .section { --bed-shadow: inset 0 2px 6px #000, inset 0 0 0 1px var(--border); }
      `,
    )
    expect(bad.map((v) => `${v.selector}::${v.property}`)).toEqual([
      '.alook-tn[data-tn-mode="dark"] .row::box-shadow',
      ":global(.dark) .tray::box-shadow",
      '[data-theme-mode="dark"] .pill::box-shadow',
      ".dark .section::--bed-shadow",
    ])

    const good = collectDarkOnlyInsetRingViolations(
      "synthetic-inset-good.css",
      `
        .alook-tn .well {
          box-shadow: inset 0 1.5px 2px rgb(60 45 20 / 14%), inset 0 0 0 1px rgb(60 45 20 / 6%);
        }
        .alook-tn[data-tn-mode="dark"] .well {
          box-shadow: inset 0 1px 2px #000, inset 0 0 0 1px rgb(255 255 255 / 6%);
        }
        .alook-tn[data-tn-mode="dark"] .row {
          box-shadow: inset 0 4px 6px -2px #000, inset 0 -1px 0 rgb(210 220 240 / 30%);
        }
        .focusable:focus-visible, :global(.dark) .focusable:focus-visible {
          box-shadow: inset 0 0 0 2px var(--ring);
        }
      `,
    )
    expect(good).toEqual([])
  })

  it("forbids dark-only outer 0 0 0 <N>px box-shadows without Light parity across all web CSS files", () => {
    const srcDir = resolve(webRoot, "src")
    const violations = listCssFiles(srcDir).flatMap((absPath) =>
      collectDarkOnlyOuterRingViolations(
        relative(webRoot, absPath).replaceAll("\\", "/"),
        readFileSync(absPath, "utf8"),
      ),
    )
    expect(violations).toEqual([])
  })

  it("catches dark-only outer ring patterns while allowing Light+Dark pairs and paired focus rings", () => {
    const bad = collectDarkOnlyOuterRingViolations(
      "synthetic-outer.css",
      `
        .alook-tn .composer { box-shadow: inset 0 1px 2px rgb(60 45 20 / 7%); }
        .alook-tn[data-tn-mode="dark"] .composer {
          box-shadow: inset 0 1px 0 rgb(255 255 255 / 8%), 0 0 0 1px var(--tn-line);
        }
        :global(.dark) .badge {
          box-shadow: var(--lift, 0 2px 4px #000, 0px 0px 0px 0.5px #fff);
        }
        [data-theme-mode="dark"] .card {
          box-shadow: 0 12px 24px #000, 0 0 0 1.5px rgb(255 255 255 / 12%) !important;
        }
        .dark .surface { --lift-shadow: inset 0 1px 0 #fff, 0 0 0 1px var(--border); }
        .dark .only-focus:focus-visible { box-shadow: 0 0 0 2px var(--ring); }
      `,
    )
    expect(bad.map((v) => `${v.selector}::${v.property}`)).toEqual([
      '.alook-tn[data-tn-mode="dark"] .composer::box-shadow',
      ":global(.dark) .badge::box-shadow",
      '[data-theme-mode="dark"] .card::box-shadow',
      ".dark .surface::--lift-shadow",
      ".dark .only-focus:focus-visible::box-shadow",
    ])

    const good = collectDarkOnlyOuterRingViolations(
      "synthetic-outer-good.css",
      `
        .alook-tn .sheet { box-shadow: 0 0 0 1px var(--tn-line), 0 16px 32px rgb(0 0 0 / 20%); }
        .alook-tn[data-tn-mode="dark"] .sheet {
          box-shadow: 0 0 0 1px rgb(255 255 255 / 16%), 0 16px 32px rgb(0 0 0 / 80%);
        }
        .dot { --dot-shadow: 0 0 0 2px rgb(245 158 11 / 28%); }
        :global(.alook-tn[data-tn-mode="dark"]) .dot,
        :global([data-tn-mode="dark"] .alook-tn:not([data-tn-mode="light"])) .dot,
        :global(.dark) .dot {
          --dot-shadow: 0 0 0 2px rgb(251 191 36 / 34%), 0 0 8px rgb(245 158 11 / 55%);
        }
        .alook-tn button.key:focus-visible { box-shadow: 0 0 0 2px var(--ring); }
        .alook-tn[data-tn-mode="dark"] button.key:not(:disabled):focus-visible {
          box-shadow: 0 0 0 2px var(--ring), 0 2px 8px rgb(0 0 0 / 40%);
        }
        .alook-tn[data-tn-mode="dark"] .pill {
          box-shadow: inset 0 1px 0 rgb(255 255 255 / 10%), 0 1px 0 rgb(255 255 255 / 6%);
        }
      `,
    )
    expect(good).toEqual([])
  })

  it("forbids CSS-var borders resolving transparent or unset in Light vs colored in Dark across all web CSS", () => {
    const srcDir = resolve(webRoot, "src")
    const files = listCssFiles(srcDir).map((absPath) => ({
      file: relative(webRoot, absPath).replaceAll("\\", "/"),
      css: readFileSync(absPath, "utf8"),
    }))
    expect(collectDarkOnlyVarBorderViolations(files)).toEqual([])
  })

  it("catches dark-only var() border asymmetry while allowing symmetric Light+Dark border tokens", () => {
    const bad = collectDarkOnlyVarBorderViolations([
      {
        file: "tokens.css",
        css: `
          .alook-tn[data-tn-mode="dark"] .bar { --bar-border: var(--tn-line); }
          .card { --card-rim: transparent; }
          .dark .card { --card-rim: rgb(255 255 255 / 14%); }
          .chip { --chip-rim: rgba(0, 0, 0, 0); }
          .dark .chip { --chip-rim: #444; }
          .dark .panel { --panel-rim: var(--border); }
        `,
      },
      {
        file: "components.css",
        css: `
          .alook-tn .bar { border-color: var(--bar-border, transparent) !important; }
          .card { border: 1px solid var(--card-rim); }
          .chip { border-top-color: var(--chip-rim); }
          .panel { border-bottom-color: var(--panel-rim); }
        `,
      },
    ])
    expect(bad.map((v) => `${v.selector}::${v.property}`)).toEqual([
      ".alook-tn .bar::border-color",
      ".card::border",
      ".chip::border-top-color",
      ".panel::border-bottom-color",
    ])

    const good = collectDarkOnlyVarBorderViolations([
      {
        file: "symmetric.css",
        css: `
          .alook-tn { --tn-line: oklch(0.86 0.012 80); }
          .alook-tn[data-tn-mode="dark"] { --tn-line: oklch(1 0 0 / 9%); }
          .alook-tn .panel { border: 1px solid var(--tn-line); }
          .alook-tn .bar { border-color: transparent !important; }
          .alook-tn[data-tn-mode="dark"] .btn {
            --neon: 212 212 212;
            border-color: rgb(var(--neon) / 50%);
          }
        `,
      },
    ])
    expect(good).toEqual([])
  })
})
