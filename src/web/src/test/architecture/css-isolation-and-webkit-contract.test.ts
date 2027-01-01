import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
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
  "components/brand/festive-lights.module.css": 57,
  "components/brand/technostalgia-community.css": 386,
  "components/brand/technostalgia.css": 101,
  "components/community/messages/markdown/streamdown-message.css": 169,
  "components/community/onboarding-tiles/onboarding-tiles.module.css": 1,
  "components/community/schedule/schedule.module.css": 14,
  "components/community/shell/community-shell-layout.module.css": 2,
  "components/community/shell/inbox/community-inbox-popover.module.css": 9,
  "components/community/shell/quick-switcher-dialog.module.css": 4,
  "components/community/shell/user-bar/user-bar.module.css": 3,
  "components/community/social/bot-mark-sticker.module.css": 1,
  "components/community/tasks/message-task-pill.module.css": 1,
  "components/home/landing-page.module.css": 21,
  "components/marketing/directory-pages.module.css": 1,
  "components/ui/swipe-container.module.css": 5,
}

const CLASS_TILDE_SELECTOR_RATCHET: Readonly<Record<string, number>> = {
  "components/brand/festive-lights.module.css": 7,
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
const MAX_INLINE_CSS_SVG_URI_BYTES = 4 * 1024
const MAX_PUBLIC_RASTER_BYTES = 100 * 1024
const CSS_URL_RE = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]+))\s*\)/gi
const CSS_IMAGE_SET_START_RE = /(?:(?:-webkit-)?image-set)\s*\(/gi
const CSS_QUOTED_STRING_RE = /"([^"]*)"|'([^']*)'/g
const TEST_FILE_PATH_RE = /(?:\.(?:test|spec|webkit)\.[cm]?[jt]sx?$|(?:^|[\\/])test[\\/])/i
const EXTERNAL_RASTER_URL_RE = /^(?!data:)[^?#]*\.(?:png|jpe?g|webp|gif|avif)(?:[?#].*)?$/i
const INLINE_RASTER_DATA_URI_RE = /^data:image\/(?:png|jpe?g|webp|gif|avif)(?:;[^,]*)?,[\s\S]+$/i
const INLINE_SVG_DATA_URI_RE = /^data:image\/svg\+xml(?:;[^,]*)?,[\s\S]+$/i
const INLINE_STYLE_IMAGE_PROPS = new Set([
  "backgroundImage",
  "background",
  "maskImage",
  "WebkitMaskImage",
  "mask",
  "WebkitMask",
])
const BLOG_SRC_ROOT = path.resolve(SRC_ROOT, "../blog/src")
const PUBLIC_ROOT = path.resolve(SRC_ROOT, "../public")
const REPO_ROOT = path.resolve(SRC_ROOT, "../../..")

// Frozen large raster allowlist in src/web/public (exact monotonic byte caps; net-new rasters must stay <= 100 KiB).
const LARGE_PUBLIC_RASTER_ALLOWLIST: Readonly<Record<string, number>> = {
  "contact/gus-photo.jpeg": 155 * 1024,
  "landing/values/attention.webp": 125 * 1024,
  "landing/values/context.webp": 150 * 1024,
  "landing/values/flows.webp": 115 * 1024,
  "social/readme-card-58c75311e5ba.png": 220 * 1024,
  "social/readme-card-5bd18df22853.png": 225 * 1024,
}

// Legacy/convention public assets not referenced by literal path in source (must never grow).
const FROZEN_UNREFERENCED_PUBLIC_ASSETS = new Set<string>([
  "social/readme-card-58c75311e5ba.png",
])

// Prefixes dynamically constructed via template literals (e.g., `/landing/posters/${scene}-dark.webp`).
const DYNAMIC_PUBLIC_IMAGE_PREFIXES = [
  "landing/posters/",
  "landing/people/",
  "download/character-",
  "providers/",
] as const

const normSel = (s: string) => s.replace(/\s+/g, " ").trim()

function checkCssImageCandidate(raw: string, file: string, sourceKind: "url" | "image-set"): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (EXTERNAL_RASTER_URL_RE.test(trimmed)) {
    return `${file}: external raster ${sourceKind}(${trimmed})`
  }
  if (INLINE_RASTER_DATA_URI_RE.test(trimmed)) {
    const bytes = Buffer.byteLength(trimmed, "utf8")
    if (bytes > MAX_INLINE_CSS_RASTER_URI_BYTES) {
      return `${file}: inline raster data URI ${bytes}B exceeds ${MAX_INLINE_CSS_RASTER_URI_BYTES}B`
    }
  }
  if (INLINE_SVG_DATA_URI_RE.test(trimmed)) {
    const bytes = Buffer.byteLength(trimmed, "utf8")
    if (bytes > MAX_INLINE_CSS_SVG_URI_BYTES) {
      return `${file}: inline svg data URI ${bytes}B exceeds ${MAX_INLINE_CSS_SVG_URI_BYTES}B`
    }
  }
  return null
}

function findCssRasterTextureViolations(css: string, file: string): string[] {
  const hits: string[] = []
  const stripped = stripCssComments(css)
  for (const match of stripped.matchAll(CSS_URL_RE)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? ""
    const hit = checkCssImageCandidate(raw, file, "url")
    if (hit) hits.push(hit)
  }
  for (const match of stripped.matchAll(CSS_IMAGE_SET_START_RE)) {
    const openIdx = (match.index ?? 0) + match[0].length - 1
    const closeIdx = findClose(stripped, openIdx, "(", ")")
    // Strip nested url(...) inside image-set(...) so only bare quoted strings are inspected here.
    const body = stripped.slice(openIdx + 1, closeIdx).replace(CSS_URL_RE, "")
    for (const qm of body.matchAll(CSS_QUOTED_STRING_RE)) {
      const raw = qm[1] ?? qm[2] ?? ""
      const hit = checkCssImageCandidate(raw, file, "image-set")
      if (hit) hits.push(hit)
    }
  }
  return hits
}

function combineStringSegments(left: string[], right: string[]): string[] {
  const out: string[] = []
  for (const l of left) {
    for (const r of right) {
      out.push(`${l}${r}`)
      if (out.length >= 16) return out
    }
  }
  return out
}

function collectStaticStringSegments(expr: ts.Expression): string[] {
  const unwrapped = unwrapTsExpression(expr)
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return [unwrapped.text]
  }
  if (ts.isTemplateExpression(unwrapped)) {
    let variants = [unwrapped.head.text]
    for (const span of unwrapped.templateSpans) {
      const inner = collectStaticStringSegments(span.expression)
      const mid = inner.length > 0 ? inner : ["__EXPR__"]
      variants = combineStringSegments(variants, mid.map((seg) => `${seg}${span.literal.text}`))
    }
    return variants
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = collectStaticStringSegments(unwrapped.left)
    const right = collectStaticStringSegments(unwrapped.right)
    if (left.length === 0 && right.length === 0) return []
    return combineStringSegments(
      left.length > 0 ? left : ["__EXPR__"],
      right.length > 0 ? right : ["__EXPR__"],
    )
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return [
      ...collectStaticStringSegments(unwrapped.whenTrue),
      ...collectStaticStringSegments(unwrapped.whenFalse),
    ]
  }
  return []
}

function findJsxInlineStyleImageViolations(sf: ts.SourceFile, fileRel: string): string[] {
  const hits: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const styleInit = getJsxAttribute(node.attributes, "style")?.initializer
      const obj = styleInit && ts.isJsxExpression(styleInit) && styleInit.expression
        ? unwrapTsExpression(styleInit.expression)
        : null
      if (obj && ts.isObjectLiteralExpression(obj)) {
        for (const prop of obj.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const propName = ts.isIdentifier(prop.name)
            ? prop.name.text
            : ts.isStringLiteral(prop.name)
              ? prop.name.text
              : null
          if (!propName || !INLINE_STYLE_IMAGE_PROPS.has(propName)) continue
          for (const segment of collectStaticStringSegments(prop.initializer)) {
            hits.push(...findCssRasterTextureViolations(segment, `${fileRel} style.${propName}`))
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return hits
}

function walkFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else out.push(full)
  }
  return out
}

function isPublicAssetReferenced(corpus: string, rel: string): boolean {
  const escaped = rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?:^|[\\s"'\\(\`/=:])${escaped}(?:$|[\\s"'\\)\`?#])`).test(corpus)
}

function collectPublicAssetViolations(): string[] {
  const hits: string[] = []
  const publicImages = walkFiles(PUBLIC_ROOT)
    .map((abs) => ({
      abs,
      rel: path.relative(PUBLIC_ROOT, abs).replaceAll("\\", "/"),
    }))
    .filter(({ rel }) => !rel.startsWith("fonts/") && /\.(?:png|jpe?g|webp|gif|avif|svg|ico)$/i.test(rel))
    .sort((a, b) => a.rel.localeCompare(b.rel))

  const publicSet = new Set(publicImages.map((img) => img.rel))
  for (const allowed of Object.keys(LARGE_PUBLIC_RASTER_ALLOWLIST)) {
    if (!publicSet.has(allowed)) hits.push(`stale LARGE_PUBLIC_RASTER_ALLOWLIST entry: ${allowed}`)
  }
  for (const allowed of FROZEN_UNREFERENCED_PUBLIC_ASSETS) {
    if (!publicSet.has(allowed)) hits.push(`stale FROZEN_UNREFERENCED_PUBLIC_ASSETS entry: ${allowed}`)
  }

  const refCorpusRoots = [
    SRC_ROOT,
    BLOG_SRC_ROOT,
    path.join(REPO_ROOT, "src/storybook/stories"),
    path.join(REPO_ROOT, "src/benchmark/src"),
  ]
  const corpusChunks: string[] = []
  for (const metaFile of ["_headers", "manifest.json", "_redirects"]) {
    const full = path.join(PUBLIC_ROOT, metaFile)
    if (existsSync(full)) corpusChunks.push(readFileSync(full, "utf8"))
  }
  for (const root of refCorpusRoots) {
    for (const file of walkFiles(root)) {
      if (!/\.(?:ts|tsx|js|jsx|mjs|cjs|css|json|md|mdx|html)$/i.test(file)) continue
      if (TEST_FILE_PATH_RE.test(file)) continue
      corpusChunks.push(readFileSync(file, "utf8"))
    }
  }
  const corpus = corpusChunks.join("\n")

  for (const { abs, rel } of publicImages) {
    const isRaster = /\.(?:png|jpe?g|webp|gif|avif)$/i.test(rel)
    if (isRaster) {
      const size = statSync(abs).size
      const cap = LARGE_PUBLIC_RASTER_ALLOWLIST[rel] ?? MAX_PUBLIC_RASTER_BYTES
      if (size > cap) {
        hits.push(`public/${rel}: ${size}B exceeds raster budget ${cap}B`)
      }
    }
    const isDynamicPrefix = DYNAMIC_PUBLIC_IMAGE_PREFIXES.some((prefix) => rel.startsWith(prefix))
    if (isDynamicPrefix || FROZEN_UNREFERENCED_PUBLIC_ASSETS.has(rel)) continue
    if (!isPublicAssetReferenced(corpus, rel)) {
      hits.push(`public/${rel}: unreferenced asset (remove or wire reference)`)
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
  const blogCssFiles = existsSync(BLOG_SRC_ROOT)
    ? listCssFiles(BLOG_SRC_ROOT).map((abs) => ({
        rel: `blog/src/${path.relative(BLOG_SRC_ROOT, abs).replaceAll("\\", "/")}`,
        css: readFileSync(abs, "utf8"),
      }))
    : []
  const allCssFiles = [...cssFiles, ...blogCssFiles]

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

  it("forbids external raster url()/image-set(), caps inline data URIs, and enforces public/ asset budgets", () => {
    expect(blogCssFiles.length).toBeGreaterThan(0)
    expect(allCssFiles.flatMap((f) => findCssRasterTextureViolations(f.css, f.rel))).toEqual([])
    expect(
      walkProductionTs(SRC_ROOT).flatMap((rel) => findJsxInlineStyleImageViolations(parseTs(rel), rel)),
    ).toEqual([])
    expect(
      existsSync(BLOG_SRC_ROOT)
        ? walkProductionTs(BLOG_SRC_ROOT, [], BLOG_SRC_ROOT).flatMap((rel) => {
            const full = path.join(BLOG_SRC_ROOT, rel)
            return findJsxInlineStyleImageViolations(
              parseTsFixture(readFileSync(full, "utf8"), full),
              `blog/src/${rel}`,
            )
          })
        : [],
    ).toEqual([])
    expect(collectPublicAssetViolations()).toEqual([])

    const okInline = `.a { background-image: url("data:image/png;base64,${"A".repeat(100)}"); }`
    const overInline = `.a { background-image: url("data:image/png;base64,${"A".repeat(10 * 1024)}"); }`
    const svgUri = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http://www.w3.org/2000/svg%22/%3E"
    const svgInline = `.a { mask-image: url("${svgUri}"); }`
    const overSvgInline = `.a { background-image: url("data:image/svg+xml,${"A".repeat(4 * 1024)}"); }`
    const externalCss = [
      '.a { background: url("/foo.png"); }',
      ".b { background: url('./foo.webp?v=1'); }",
      '.c { background: url("https://example.com/a.jpg#frag"); }',
      '.d { background-image: image-set("/foo.webp" 1x, "/foo@2x.png" 2x); }',
      ".e { background-image: -webkit-image-set('/bar.avif' 1x); }",
      '.f { background-image: image-set(url("ok.svg") 1x, "/nested-huge.png" 2x); }',
      "/* url('/ignored.png') image-set('/ignored.webp' 1x) */",
    ].join("\n")
    expect(findCssRasterTextureViolations(okInline, "fixture.css")).toEqual([])
    expect(findCssRasterTextureViolations(svgInline, "fixture.css")).toEqual([])
    expect(findCssRasterTextureViolations(overInline, "fixture.css")).toHaveLength(1)
    expect(findCssRasterTextureViolations(overSvgInline, "fixture.css")).toHaveLength(1)
    expect(findCssRasterTextureViolations(externalCss, "fixture.css")).toHaveLength(7)

    const badTsx = parseTsFixture(
      [
        'const host = "https://cdn.example.com"',
        "const dark = true",
        'export const A = () => <div style={{ backgroundImage: `url("/leak.png")`,',
        '  maskImage: `image-set("/m.webp" 1x)` }} />',
        'export const Tpl = () => <div style={{ backgroundImage: `url("${host}/tpl-leak.png")` }} />',
        'export const CondTpl = () => <div style={{ backgroundImage: `url("${dark ? "/d.png" : "/l.webp"}")` }} />',
        'export const Bin = () => <div style={{ backgroundImage: "url(\'" + host + "/bin.jpg\')" }} />',
        `export const B = () => <div style={{ backgroundImage: "url('data:image/svg+xml,${"A".repeat(4 * 1024)}')" }} />`,
        'export const Good = () => <div style={{ backgroundImage: "radial-gradient(circle, red, blue)" }} />',
      ].join("\n"),
      "fixture.tsx",
    )
    expect(findJsxInlineStyleImageViolations(badTsx, "fixture.tsx")).toHaveLength(7)

    expect(isPublicAssetReferenced('<img src="/contact/gus-photo.jpeg" />', "contact/gus-photo.jpeg")).toBe(true)
    expect(isPublicAssetReferenced("const name = 'gus-photo.jpeg'", "contact/gus-photo.jpeg")).toBe(false)
    expect(
      TEST_FILE_PATH_RE.test("/repo/src/web/src/test/architecture/css-isolation-and-webkit-contract.test.ts"),
    ).toBe(true)
  })

  it("enforces DM sidebar inset hairline geometry, retina scaling, and fine-pointer hover gating", () => {
    const dmCss = cssFiles.find((f) => f.rel === "components/community/channels/dm/dm-sidebar.module.css")
    expect(dmCss).toBeDefined()
    const rules = collectRules(dmCss!.css)
    const declMap = (r: ParsedRule) => new Map(r.decls.map((d) => [d.property, d.value]))

    const baseDivider = rules.find(
      (r) => r.media === null && r.selectors.includes('.item[data-inset-divider="true"]::after'),
    )
    expect(baseDivider).toBeDefined()
    const baseDecls = declMap(baseDivider!)
    expect(baseDecls.get("inset-inline-start")).toBe("52px")
    expect(baseDecls.get("inset-inline-end")).toBe("8px")
    expect(baseDecls.get("height")).toBe("1px")
    expect(baseDecls.get("pointer-events")).toBe("none")

    const retinaDivider = rules.find(
      (r) =>
        r.media === "(min-resolution: 2dppx)"
        && r.selectors.includes('.item[data-inset-divider="true"]::after'),
    )
    expect(retinaDivider).toBeDefined()
    const retinaDecls = declMap(retinaDivider!)
    expect(retinaDecls.get("transform")).toBe("scaleY(0.5)")
    expect(retinaDecls.get("transform-origin")).toBe("bottom")

    const hoverDividerRules = rules.filter((r) => r.selectors.some((s) => s.includes(":hover")))
    expect(hoverDividerRules.length).toBeGreaterThan(0)
    for (const rule of hoverDividerRules) {
      expect(rule.media).toBe("(hover: hover) and (pointer: fine)")
    }
  })
})
