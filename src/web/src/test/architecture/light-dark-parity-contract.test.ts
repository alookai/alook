import { readFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import { findClose, listCssFiles, parseCssDecls, splitTopLevel, stripCssComments } from "./css-scan-utils"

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
const BORDER_STRIP_VALUE_RE = /^(?:0(?:px|rem|em)?|none)(?:\s+!important)?$/i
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

function isUniformInsetRingLayer(layer: string): boolean {
  const tokens = splitTopLevelTokens(layer)
  if (!tokens.some((t) => t.toLowerCase() === "inset")) return false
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

function hasUniformInsetRingLayer(rawValue: string): boolean {
  const value = rawValue.replace(/\s*!important\s*$/i, "").trim()
  const inspectSegments = (expr: string): boolean => {
    for (const part of splitTopLevel(expr, ",")) {
      const layer = part.trim()
      if (!layer) continue
      if (isUniformInsetRingLayer(layer)) return true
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
    .replace(/\[data-tn-mode="dark"\]\s+\.alook-tn:not\(\[data-tn-mode="light"\]\)/g, ".alook-tn")
    .replace(/\.alook-tn\[data-tn-mode="dark"\]/g, ".alook-tn")
    .replace(/:global\(\s*(?:html)?(?:\.dark|\[data-(?:tn|theme|color|tn-page)-mode="dark"\])\s*\)/g, "")
    .replace(/(?:html)?(?:\.dark|\[data-(?:tn|theme|color|tn-page)-mode="dark"\])/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

function collectDarkOnlyInsetRingViolations(fileLabel: string, cssText: string): CssDarkGeometryViolation[] {
  const blocks = walkCssBlocks(stripCssComments(cssText))
  const lightRingKeys = new Set<string>()
  const violations: CssDarkGeometryViolation[] = []

  for (const block of blocks) {
    if (block.selectors.length === 0) continue
    const isDarkOnly = block.selectors.every((sel) => DARK_SELECTOR_RE.test(sel))
    if (isDarkOnly) continue
    for (const decl of block.declarations) {
      if (decl.property !== "box-shadow" && !decl.property.startsWith("--")) continue
      if (!hasUniformInsetRingLayer(decl.value)) continue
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
      if (!hasUniformInsetRingLayer(decl.value)) continue
      const subjects = block.selectors.flatMap((sel) =>
        expandSelectorBranches(sel).map((branch) => normalizeParitySubject(branch)),
      )
      const allPairedWithLight =
        subjects.length > 0 && subjects.every((subj) => lightRingKeys.has(`${subj}::${decl.property}`))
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
})
