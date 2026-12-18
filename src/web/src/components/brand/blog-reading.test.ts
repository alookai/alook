import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

interface CssRule {
  selector: string
  declarations: Map<string, string>
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "")
}

function extractScopeBody(css: string, scopeHeader: string): string {
  const start = css.indexOf(scopeHeader)
  if (start === -1) throw new Error(`Missing scope header: ${scopeHeader}`)
  const openBrace = css.indexOf("{", start)
  if (openBrace === -1) throw new Error(`Missing opening brace for: ${scopeHeader}`)

  let depth = 0
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1
    else if (css[i] === "}") {
      depth -= 1
      if (depth === 0) return css.slice(openBrace + 1, i)
    }
  }
  throw new Error(`Unclosed scope block: ${scopeHeader}`)
}

function parseScopedRules(scopeBody: string): CssRule[] {
  const rules: CssRule[] = []
  let i = 0
  while (i < scopeBody.length) {
    while (i < scopeBody.length && /\s/.test(scopeBody[i]!)) i += 1
    if (i >= scopeBody.length) break

    const openBrace = scopeBody.indexOf("{", i)
    if (openBrace === -1) break
    const selector = scopeBody.slice(i, openBrace).replace(/\s+/g, " ").trim()

    let depth = 0
    let closeBrace = -1
    for (let j = openBrace; j < scopeBody.length; j += 1) {
      if (scopeBody[j] === "{") depth += 1
      else if (scopeBody[j] === "}") {
        depth -= 1
        if (depth === 0) {
          closeBrace = j
          break
        }
      }
    }
    if (closeBrace === -1) break

    const body = scopeBody.slice(openBrace + 1, closeBrace)
    i = closeBrace + 1
    if (selector.startsWith("@")) continue

    const declarations = new Map<string, string>()
    for (const part of body.split(";")) {
      const colon = part.indexOf(":")
      if (colon === -1) continue
      const prop = part.slice(0, colon).trim().toLowerCase()
      const value = part.slice(colon + 1).replace(/\s+/g, " ").trim()
      if (prop && value) declarations.set(prop, value)
    }
    rules.push({ selector, declarations })
  }
  return rules
}

function mergedDeclarationsFor(rules: CssRule[], selector: string): Map<string, string> {
  const merged = new Map<string, string>()
  for (const rule of rules) {
    if (rule.selector !== selector) continue
    for (const [prop, value] of rule.declarations) merged.set(prop, value)
  }
  return merged
}

describe("blog-reading.css table layout contract", () => {
  const css = stripCssComments(
    readFileSync(resolve(import.meta.dirname, "blog-reading.css"), "utf8"),
  )
  const rules = parseScopedRules(
    extractScopeBody(css, "@scope (.blog-prose) to ([data-guide-demo], [data-blog-callout])"),
  )

  it("applies sticky-header scroll offset to headings and empty preserved anchors", () => {
    const headingDecls = mergedDeclarationsFor(rules, ":scope :where(h2, h3, h4, h5, h6)")
    const anchorDecls = mergedDeclarationsFor(rules, ":scope :where(span, a)[id]:empty")
    expect(headingDecls.get("scroll-margin-top")).toBe("5rem")
    expect(anchorDecls.get("display")).toBe("block")
    expect(anchorDecls.get("scroll-margin-top")).toBe("5rem")
  })

  it("wraps table headers at word boundaries instead of forcing nowrap overflow", () => {
    const thDecls = mergedDeclarationsFor(rules, ":scope th")
    expect(thDecls.get("white-space")).toBe("normal")

    const cellDecls = mergedDeclarationsFor(rules, ":scope :where(th, td)")
    expect(cellDecls.get("overflow-wrap")).toBe("normal")
    expect(cellDecls.get("word-break")).toBe("normal")
  })

  it("preserves mobile horizontal scroll min-widths for 3+ and 4+ column tables", () => {
    const scrollDecls = mergedDeclarationsFor(rules, ":scope .blog-table-scroll")
    expect(scrollDecls.get("overflow-x")).toBe("auto")

    const threeCol = mergedDeclarationsFor(rules, ":scope .blog-table-scroll > table:has(tr > :nth-child(3))")
    const fourCol = mergedDeclarationsFor(rules, ":scope .blog-table-scroll > table:has(tr > :nth-child(4))")
    expect(threeCol.get("min-width")).toBe("30rem")
    expect(fourCol.get("min-width")).toBe("40rem")
  })

  it("tightens typography and cell padding for 5-column tables so they fit the desktop prose column", () => {
    const fiveColTable = mergedDeclarationsFor(
      rules,
      ":scope .blog-table-scroll > table:has(tr > :nth-child(5))",
    )
    const fiveColCells = mergedDeclarationsFor(
      rules,
      ":scope .blog-table-scroll > table:has(tr > :nth-child(5)) :where(th, td)",
    )

    expect(fiveColTable.get("font-size")).toBe("0.8125rem")
    expect(fiveColTable.get("line-height")).toBe("1.5")
    expect(fiveColCells.get("padding")).toBe("0.5rem 0.625rem")
  })

  it("renders a mobile-only sticky scroll cue on wide tables without transition-all", () => {
    const mobileRules = parseScopedRules(extractScopeBody(css, "@media (max-width: 639px)"))
    const cue = mergedDeclarationsFor(
      mobileRules,
      ":scope .blog-table-scroll:has(> table tr > :nth-child(3))::before",
    )
    expect(cue.get("content")).toBe('"Scroll →"')
    expect(cue.get("position")).toBe("sticky")
    expect(cue.get("left")).toBe("0")
    expect(cue.get("pointer-events")).toBe("none")
    expect(cue.get("color")).toBe("var(--tn-muted)")
    for (const rule of [...rules, ...mobileRules]) {
      expect(rule.declarations.get("transition") ?? "").not.toMatch(/\ball\b/)
    }
  })
})
