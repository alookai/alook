import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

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

const DARK_SELECTOR_RE =
  /(?:^|[\s>+~:(,])\.dark(?=$|[\s>+~:.#[,)])|data-tn-mode="dark"|data-theme-mode="dark"|data-color-mode="dark"/

const BORDER_WIDTH_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block))?-width$/
const BORDER_SHORTHAND_PROP_RE = /^border(?:-(?:top|right|bottom|left|inline|block))?$/
const BORDER_STRIP_VALUE_RE = /^(?:0(?:px|rem|em)?|none)(?:\s+!important)?$/i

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

function stripCssComments(css: string): string {
  let out = ""
  let quote: string | null = null
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i]!
    const next = css[i + 1]
    if (quote) {
      out += ch
      if (ch === "\\" && i + 1 < css.length) {
        out += next!
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < css.length && !(css[i] === "*" && css[i + 1] === "/")) {
        i += 1
      }
      i += 1
      out += " "
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    out += ch
  }
  return out
}

function splitCssSelectorList(selectorList: string): string[] {
  const out: string[] = []
  let current = ""
  let parenDepth = 0
  let bracketDepth = 0
  let quote: string | null = null

  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i]!
    if (quote) {
      current += ch
      if (ch === "\\" && i + 1 < selectorList.length) {
        current += selectorList[i + 1]!
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === "(") {
      parenDepth += 1
      current += ch
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1
      current += ch
    } else if (ch === "[") {
      bracketDepth += 1
      current += ch
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1
      current += ch
    } else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = current.trim()
      if (trimmed) out.push(trimmed)
      current = ""
    } else {
      current += ch
    }
  }
  const tail = current.trim()
  if (tail) out.push(tail)
  return out
}

type ParsedCssBlock = {
  selectors: string[]
  declarations: Array<{ property: string; value: string }>
}

function parseDeclarations(declBlock: string): Array<{ property: string; value: string }> {
  const out: Array<{ property: string; value: string }> = []
  let current = ""
  let parenDepth = 0
  let quote: string | null = null

  const flush = () => {
    const idx = current.indexOf(":")
    if (idx !== -1) {
      const property = current.slice(0, idx).trim().toLowerCase()
      const value = current.slice(idx + 1).trim()
      if (property) out.push({ property, value })
    }
    current = ""
  }

  for (let i = 0; i < declBlock.length; i += 1) {
    const ch = declBlock[i]!
    if (quote) {
      current += ch
      if (ch === "\\" && i + 1 < declBlock.length) {
        current += declBlock[i + 1]!
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === "(") {
      parenDepth += 1
      current += ch
    } else if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1
      current += ch
    } else if (ch === ";" && parenDepth === 0) {
      flush()
    } else {
      current += ch
    }
  }
  if (current.trim()) flush()
  return out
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

    const selectors = splitCssSelectorList(header)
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
      declarations: parseDeclarations(declBuf),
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
})
