import { readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import {
  findClose, listCssFiles, parseCssDecls, scanTopLevel, splitCombinatorParts,
  splitTopLevel, stripCssComments, type CssDeclaration,
} from "./css-scan-utils"
import {
  extractClassStrings, getJsxAttribute, jsxTagName, parseTs, parseTsFixture,
  SRC_ROOT, unwrapTsExpression, walkProductionTs,
} from "./ts-scan-utils"

const PURE_GLOBAL_MODULE_RATCHET: Readonly<Record<string, number>> = {
  "app/brand-visual/brand-visual.module.css": 2,
  "components/home/landing-interactive-demo-frame.module.css": 10,
  "components/home/landing-page.module.css": 2,
}

const UNLAYERED_IMPORTANT_RATCHET: Readonly<Record<string, number>> = {
  "app/(auth)/sign-in/sign-in-mobile-typewriter.module.css": 1,
  "app/brand-visual/brand-visual.module.css": 5,
  "app/community-globals.css": 24,
  "app/contact/contact.module.css": 2,
  "app/globals.css": 15,
  "app/pricing/pricing.module.css": 3,
  "components/brand/blog-reading.css": 4,
  "components/brand/shipmas.module.css": 57,
  "components/brand/technostalgia-community.css": 386,
  "components/brand/technostalgia.css": 103,
  "components/community/messages/markdown/streamdown-message.css": 169,
  "components/community/onboarding-tiles/onboarding-tiles.module.css": 1,
  "components/community/schedule/schedule.module.css": 14,
  "components/community/shell/community-shell-layout.module.css": 2,
  "components/community/shell/inbox/community-inbox-popover.module.css": 10,
  "components/community/shell/quick-switcher-dialog.module.css": 4,
  "components/community/shell/user-bar/user-bar.module.css": 3,
  "components/community/social/bot-mark-sticker.module.css": 1,
  "components/community/tasks/message-task-pill.module.css": 1,
  "components/home/landing-page.module.css": 21,
  "components/marketing/directory-pages.module.css": 1,
  "components/ui/swipe-container.module.css": 5,
}

const CLASS_TILDE_SELECTOR_RATCHET: Readonly<Record<string, number>> = {
  "components/brand/shipmas.module.css": 7,
  "components/brand/technostalgia-community.css": 211,
  "components/brand/technostalgia.css": 22,
  "components/community/messages/markdown/inline-marks.module.css": 1,
}

interface ParsedRule {
  selectors: string[]
  decls: CssDeclaration[]
  layer: string | null
  supports: string | null
  media: string | null
  order: number
}

const FORBIDDEN_FIELDSET_DISPLAY = new Set(["flex", "inline-flex", "grid", "inline-grid"])
const ROUTE_ROOT_GLOBAL_RE = /^:global\(\s*(?:html|body)\[data-[a-z0-9-]+(?:=[^\]]+)?\]\s*\)/i
const MAX_INLINE_CSS_RASTER_URI_BYTES = 10 * 1024
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi
const EXTERNAL_RASTER_URL_RE = /^(?!data:)[^?#]*\.(?:png|jpe?g|webp|gif|avif)(?:[?#].*)?$/i
const INLINE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif)(?:;[^,]*)?,[\s\S]+$/i
const normSel = (s: string) => s.replace(/\s+/g, " ").trim()

function findCssRasterTextureViolations(css: string, file: string): string[] {
  const hits: string[] = []
  for (const match of stripCssComments(css).matchAll(CSS_URL_RE)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim()
    if (!raw) continue
    if (EXTERNAL_RASTER_URL_RE.test(raw)) {
      hits.push(`${file}: external raster url(${raw})`)
    } else if (INLINE_RASTER_DATA_URI_RE.test(raw)) {
      const bytes = Buffer.byteLength(raw, "utf8")
      if (bytes > MAX_INLINE_CSS_RASTER_URI_BYTES) {
        hits.push(`${file}: inline raster data URI ${bytes}B exceeds ${MAX_INLINE_CSS_RASTER_URI_BYTES}B`)
      }
    }
  }
  return hits
}

function collectRules(
  css: string,
  ctx = { layer: null as string | null, supports: null as string | null, media: null as string | null },
  state = { order: 0 },
  out: ParsedRule[] = [],
  parents = [""],
): ParsedRule[] {
  const clean = stripCssComments(css)
  let i = 0
  let own = ""
  const flush = () => {
    const active = parents.filter(Boolean)
    if (active.length && own.trim()) {
      out.push({ selectors: active, decls: parseCssDecls(own), ...ctx, order: ++state.order })
    }
    own = ""
  }
  while (i < clean.length) {
    while (i < clean.length && /\s/.test(clean[i]!)) i += 1
    if (i >= clean.length) break
    const end = scanTopLevel(clean, i, (_idx, ch) => ch === "{" || ch === ";")
    const header = clean.slice(i, end).trim()
    if (end >= clean.length || clean[end] === ";") {
      if (header && !header.startsWith("@")) own += `${header};`
      i = end + 1
      continue
    }
    flush()
    const close = findClose(clean, end, "{", "}")
    const body = clean.slice(end + 1, close - 1)
    i = close
    if (!header) continue
    if (/^@(?:layer|supports|media)\b/i.test(header)) {
      const kind = header.slice(1, header.search(/\s|\(|$/)) as "layer" | "supports" | "media"
      const val = header.slice(kind.length + 1).trim() || (kind === "layer" ? "anon" : "")
      collectRules(body, { ...ctx, [kind.toLowerCase()]: val }, state, out, parents)
    } else if (/^@(?:container|scope)\b/i.test(header)) {
      collectRules(body, ctx, state, out, parents)
    } else if (!header.startsWith("@")) {
      const parts = splitTopLevel(header, ",")
      const next = parents.flatMap((p) =>
        parts.map((n) => (!p ? n : n.includes("&") ? n.replaceAll("&", p) : `${p} ${n}`)),
      )
      collectRules(body, ctx, state, out, next)
    }
  }
  flush()
  return out
}

function findGlobalBaseTypographyLeaks(css: string): string[] {
  return collectRules(css)
    .filter((r) => r.layer === "base")
    .flatMap((r) =>
      r.decls
        .filter((d) => d.property === "text-wrap" || d.property === "max-width")
        .map((d) => `${r.selectors.join(", ")} -> ${d.property}: ${d.value}`),
    )
}

function findDeadSupportsOverrides(css: string): string[] {
  const rules = collectRules(css)
  return rules
    .filter((r) => r.supports !== null)
    .flatMap((r) =>
      r.selectors.map(normSel).flatMap((sel) =>
        r.decls
          .filter((d) =>
            rules.some(
              (later) =>
                later.order > r.order
                && later.supports === null
                && later.layer === r.layer
                && later.media === r.media
                && later.selectors.some((s) => normSel(s) === sel)
                && later.decls.some((ld) => ld.property === d.property),
            ),
          )
          .map((d) => `@supports ${r.supports} { ${sel} { ${d.property} } }`),
      ),
    )
}

function inspectPureGlobalSelectors(css: string): { anchored: string[]; unanchored: string[] } {
  const anchored: string[] = []
  const unanchored: string[] = []
  for (const r of collectRules(css)) {
    for (const sel of r.selectors) {
      if (!sel.includes(":global(")) continue
      let stripped = ""
      for (let i = 0; i < sel.length; ) {
        if (sel.startsWith(":global(", i)) {
          i = findClose(sel, i + 7, "(", ")")
          stripped += " "
        } else stripped += sel[i++]!
      }
      if (/\.[a-zA-Z_-][\w-]*|#[a-zA-Z_-][\w-]*/.test(stripped)) continue
      const compact = normSel(sel)
      ;(ROUTE_ROOT_GLOBAL_RE.test(compact) ? anchored : unanchored).push(compact)
    }
  }
  return { anchored, unanchored }
}

function findCssFieldsetLayoutViolations(css: string): string[] {
  return collectRules(css)
    .filter((r) =>
      r.selectors.some((sel) => {
        const sub = splitCombinatorParts(sel).at(-1) ?? ""
        return /(?:^|[^a-zA-Z0-9_-])fieldset(?![a-zA-Z0-9_-])/i.test(sub) || sub.includes('[data-slot="field-set"]')
      }),
    )
    .flatMap((r) =>
      r.decls
        .filter((d) => d.property === "display" && FORBIDDEN_FIELDSET_DISPLAY.has(d.value.toLowerCase()))
        .map((d) => `${r.selectors.join(", ")} -> display: ${d.value}`),
    )
}

function findJsxFieldsetLayoutViolations(sf: ts.SourceFile, fileRel: string): string[] {
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = jsxTagName(node.tagName)
      if (tag === "fieldset" || tag === "FieldSet") {
        const clsInit = getJsxAttribute(node.attributes, "className")?.initializer
        const clsExpr = clsInit && (ts.isJsxExpression(clsInit) ? clsInit.expression : clsInit)
        for (const raw of clsExpr ? extractClassStrings(clsExpr, fileRel) : []) {
          for (const tok of raw.split(/\s+/).filter(Boolean)) {
            if (FORBIDDEN_FIELDSET_DISPLAY.has(tok.split(":").at(-1) ?? "")) {
              hits.push(`${fileRel}: <${tag}> uses "${tok}"`)
            }
          }
        }
        const styleInit = getJsxAttribute(node.attributes, "style")?.initializer
        const obj = styleInit && ts.isJsxExpression(styleInit) && styleInit.expression
          ? unwrapTsExpression(styleInit.expression)
          : null
        if (obj && ts.isObjectLiteralExpression(obj)) {
          for (const p of obj.properties) {
            if (
              ts.isPropertyAssignment(p)
              && ts.isIdentifier(p.name)
              && p.name.text === "display"
              && ts.isStringLiteral(p.initializer)
              && FORBIDDEN_FIELDSET_DISPLAY.has(p.initializer.text.toLowerCase())
            ) {
              hits.push(`${fileRel}: <${tag}> inline display: ${p.initializer.text}`)
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

function assertMonotonicRatchet(
  actual: Record<string, number>,
  ratchet: Readonly<Record<string, number>>,
  label: string,
): void {
  const drift: string[] = []
  for (const file of [...new Set([...Object.keys(actual), ...Object.keys(ratchet)])].sort()) {
    const got = actual[file] ?? 0
    const cap = ratchet[file] ?? 0
    if (got > cap) drift.push(`${file}: ${got} > cap ${cap} (regression)`)
    else if (got < cap) drift.push(`${file}: ${got} < cap ${cap} (tighten ratchet)`)
  }
  expect(drift, `${label} ratchet drift`).toEqual([])
}

describe("CSS cross-surface isolation and WebKit layout compatibility contracts", () => {
  const cssFiles = listCssFiles(SRC_ROOT).map((abs) => ({
    rel: path.relative(SRC_ROOT, abs).replaceAll("\\", "/"),
    css: readFileSync(abs, "utf8"),
  }))

  it("forbids text-wrap and max-width leaks inside globals.css @layer base", () => {
    const globals = cssFiles.find((f) => f.rel === "app/globals.css")!
    expect(findGlobalBaseTypographyLeaks(globals.css)).toEqual([])
    expect(findGlobalBaseTypographyLeaks("@layer base { h1 { text-wrap: balance; max-width: 65ch; } }")).toHaveLength(2)
  })

  it("forbids dead @supports blocks unconditionally overwritten later in the same layer", () => {
    expect(cssFiles.flatMap((f) => findDeadSupportsOverrides(f.css).map((h) => `${f.rel}: ${h}`))).toEqual([])
    const bad = "@supports (width: 1ic) { :root { --m: 40ic; } } :root { --m: 65ch; }"
    const good = ":root { --m: 65ch; } @supports (width: 1ic) { :root { --m: 40ic; } }"
    expect(findDeadSupportsOverrides(bad)).toHaveLength(1)
    expect(findDeadSupportsOverrides(good)).toEqual([])
  })

  it("forbids unanchored pure :global(...) in CSS modules and ratchets route-root anchors", () => {
    const unanchored: string[] = []
    const anchoredCounts: Record<string, number> = {}
    for (const file of cssFiles) {
      if (!file.rel.endsWith(".module.css")) continue
      const res = inspectPureGlobalSelectors(file.css)
      for (const hit of res.unanchored) unanchored.push(`${file.rel}: ${hit}`)
      if (res.anchored.length > 0) anchoredCounts[file.rel] = res.anchored.length
    }
    expect(unanchored).toEqual([])
    assertMonotonicRatchet(anchoredCounts, PURE_GLOBAL_MODULE_RATCHET, "pure :global() route anchors")
    const mixed = inspectPureGlobalSelectors(
      ':is(:global(.dark), :global([data-tn-mode="dark"])) .local { color: red; } :global(.leak) { color: blue; }',
    )
    expect(mixed.unanchored).toEqual([":global(.leak)"])
  })

  it("forbids flex/grid directly on <fieldset> or <FieldSet> in JSX and CSS", () => {
    expect(cssFiles.flatMap((f) => findCssFieldsetLayoutViolations(f.css).map((h) => `${f.rel}: ${h}`))).toEqual([])
    expect(walkProductionTs(SRC_ROOT).flatMap((rel) => findJsxFieldsetLayoutViolations(parseTs(rel), rel))).toEqual([])
    expect(findCssFieldsetLayoutViolations("fieldset { display: flex; }")).toHaveLength(1)
    const badJsx = parseTsFixture('export const A = () => <FieldSet className="sm:flex flex-col" />', "fixture.tsx")
    expect(findJsxFieldsetLayoutViolations(badJsx, "fixture.tsx")).toHaveLength(1)
  })

  it("enforces monotonic per-file ratchets for unlayered !important and [class~=] selectors", () => {
    const unlayeredImportant: Record<string, number> = {}
    const classTilde: Record<string, number> = {}
    for (const file of cssFiles) {
      const impCount = collectRules(file.css)
        .filter((r) => r.layer === null)
        .reduce((acc, r) => acc + r.decls.filter((d) => d.important).length, 0)
      if (impCount > 0) unlayeredImportant[file.rel] = impCount
      const tildeCount = (stripCssComments(file.css).match(/\[class~=/g) ?? []).length
      if (tildeCount > 0) classTilde[file.rel] = tildeCount
    }
    assertMonotonicRatchet(unlayeredImportant, UNLAYERED_IMPORTANT_RATCHET, "unlayered !important")
    assertMonotonicRatchet(classTilde, CLASS_TILDE_SELECTOR_RATCHET, "[class~=]")
  })

  it("forbids external raster url() and caps inline raster data URIs at <=10 KiB across all CSS files", () => {
    expect(cssFiles.flatMap((f) => findCssRasterTextureViolations(f.css, f.rel))).toEqual([])
    const okInline = `.a { background-image: url("data:image/png;base64,${"A".repeat(100)}"); }`
    const overInline = `.a { background-image: url("data:image/png;base64,${"A".repeat(10 * 1024)}"); }`
    const svgInline = '.a { mask-image: url("data:image/svg+xml,%3Csvg%20xmlns%3D%22http://www.w3.org/2000/svg%22/%3E"); }'
    const externalCss = [
      '.a { background: url("/foo.png"); }',
      ".b { background: url('./foo.webp?v=1'); }",
      '.c { background: url("https://example.com/a.jpg#frag"); }',
      "/* url('/ignored.png') */",
    ].join("\n")
    expect(findCssRasterTextureViolations(okInline, "fixture.css")).toEqual([])
    expect(findCssRasterTextureViolations(svgInline, "fixture.css")).toEqual([])
    expect(findCssRasterTextureViolations(overInline, "fixture.css")).toHaveLength(1)
    expect(findCssRasterTextureViolations(externalCss, "fixture.css")).toHaveLength(3)
  })
})
