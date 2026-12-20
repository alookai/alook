import { existsSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import { gzipSync } from "node:zlib"

export type LandingBuildBudget = {
  maxHtmlRawBytes: number
  maxHtmlGzipBytes: number
  maxJsChunkCount: number
  maxJsRawBytes: number
  maxJsGzipBytes: number
  maxCssFileCount: number
  maxCssRawBytes: number
  maxCssGzipBytes: number
  maxImagePreloadCount: number
  requiredPreloadHrefs: readonly string[]
  forbiddenPreloadSubstrings: readonly string[]
  forbiddenInitialJsSubstrings?: readonly string[]
  forbiddenInitialCssSubstrings?: readonly string[]
}

export type PublicRouteAssetBudget = {
  route: string
  maxJsChunkCount: number
  maxJsRawBytes: number
  maxJsGzipBytes: number
  maxCssFileCount?: number
  maxCssRawBytes?: number
  maxCssGzipBytes?: number
  forbiddenInitialJsSubstrings: readonly string[]
  forbiddenInitialCssSubstrings?: readonly string[]
}

export const FORBIDDEN_PUBLIC_JS_SUBSTRINGS: readonly string[] = [
  "pdfjs-dist",
  "pdf.worker",
  "emoji-mart",
  "mermaid",
  "katex",
  "tiptap",
  "ProseMirror",
  "@shikijs",
  "react-easy-crop",
  "videojs",
  "drizzle-orm",
  "$ZodError",
  "auxiliary-window",
  "Community read protocol confirmation mismatch",
]

export const FORBIDDEN_PUBLIC_CSS_SUBSTRINGS: readonly string[] = [
  "--tn-sticker-mask",
  "alook-tn-grid",
  "alook-tn-page",
  "community-reaction-chip-",
  "data-tn-page-mode",
  "--shipmas-",
  "consent-avatar-peek",
  ".tiptap",
  ".ProseMirror",
  ".katex",
  "user-bar-running-bots-breathe",
  "alook-work-",
  "community-shell-prepaint",
  "streamdown",
]

export const FORBIDDEN_PUBLIC_HTML_SUBSTRINGS: readonly string[] = [
  "/fonts/ma-shan-zheng/",
]

// Calibrated to the optimized baseline with ~10–15% headroom so routine copy edits
// never flake while any real JS/CSS/preload leak immediately breaks the production build:
//   HTML: 225.3 KiB raw / 35.4 KiB gz
//   JS  : 15 chunks, 1,221.6 KiB raw / 394.1 KiB gz (pre-fix: 2,693 KiB raw / 817 KiB gz)
//   CSS : 5 files, 411.8 KiB raw / 70.8 KiB gz (pre-split: 589.6 KiB raw / 91.6 KiB gz)
//   Image preloads: 3 tiny hero avatars (Hero LCP uses <picture> + fetchPriority="high" for single-image theme download)
export const LANDING_BUILD_BUDGET: LandingBuildBudget = {
  maxHtmlRawBytes: 270 * 1024,
  maxHtmlGzipBytes: 45 * 1024,
  maxJsChunkCount: 30,
  maxJsRawBytes: 1350 * 1024,
  maxJsGzipBytes: 440 * 1024,
  maxCssFileCount: 7,
  maxCssRawBytes: 455 * 1024,
  maxCssGzipBytes: 78 * 1024,
  maxImagePreloadCount: 4,
  requiredPreloadHrefs: [],
  forbiddenPreloadSubstrings: [
    "/landing/typewriter-workspace.webp",
    "/usecases/",
    "/landing/values/",
    "/landing/posters/",
    "/alook.svg",
    "googletagmanager.com",
    "pbs.twimg.com",
  ],
  forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
  forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
}

// Budgets for other critical public routes that must stay decoupled from the `/c`
// community runtime, sync `zod`, community theme CSS, showcase CSS, and lazy-only vendors:
//   /pricing (prerendered HTML): CSS 407.0 KiB raw / 69.1 KiB gz (pre-split: 585.4 KiB raw / 90.6 KiB gz)
//   /sign-in (dynamic client-reference manifest): CSS 274.8 KiB raw / 44.2 KiB gz (pre-split: 453.1 KiB raw / 65.7 KiB gz)
//   /security (prerendered HTML when present): CSS 394.8 KiB raw / 66.5 KiB gz (pre-split: 573.2 KiB raw / 88.0 KiB gz)
//   /tools (prerendered HTML): JS 16ch 1,353.1 KiB raw / 418.4 KiB gz | CSS 5f 476.4 KiB raw / 77.4 KiB gz
export const PUBLIC_ROUTE_BUDGETS: readonly (PublicRouteAssetBudget & {
  kind: "html" | "client-manifest"
  relPaths: readonly string[]
  optional?: boolean
})[] = [
  {
    route: "/download",
    kind: "html",
    relPaths: ["server/app/download.html"],
    maxJsChunkCount: 16,
    maxJsRawBytes: 1150 * 1024,
    maxJsGzipBytes: 370 * 1024,
    maxCssFileCount: 6,
    maxCssRawBytes: 440 * 1024,
    maxCssGzipBytes: 74 * 1024,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  },
  {
    route: "/pricing",
    kind: "html",
    relPaths: ["server/app/pricing.html"],
    maxJsChunkCount: 29,
    maxJsRawBytes: 1305 * 1024,
    maxJsGzipBytes: 420 * 1024,
    maxCssFileCount: 7,
    maxCssRawBytes: 450 * 1024,
    maxCssGzipBytes: 77 * 1024,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  },
  {
    route: "/sign-in",
    kind: "client-manifest",
    relPaths: ["server/app/(auth)/sign-in/page_client-reference-manifest.js"],
    maxJsChunkCount: 20,
    maxJsRawBytes: 625 * 1024,
    maxJsGzipBytes: 210 * 1024,
    maxCssFileCount: 5,
    maxCssRawBytes: 310 * 1024,
    maxCssGzipBytes: 50 * 1024,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  },
  {
    route: "/security",
    kind: "html",
    relPaths: ["server/app/security.html"],
    optional: true,
    maxJsChunkCount: 30,
    maxJsRawBytes: 1350 * 1024,
    maxJsGzipBytes: 440 * 1024,
    maxCssFileCount: 7,
    maxCssRawBytes: 440 * 1024,
    maxCssGzipBytes: 74 * 1024,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  },
  {
    route: "/tools",
    kind: "html",
    relPaths: ["server/app/tools.html"],
    maxJsChunkCount: 20,
    maxJsRawBytes: 1500 * 1024,
    maxJsGzipBytes: 465 * 1024,
    maxCssFileCount: 7,
    maxCssRawBytes: 525 * 1024,
    maxCssGzipBytes: 86 * 1024,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  },
]

export type LandingPreloadTag = {
  as: string
  href: string
  fetchPriority: string | null
}

export type ForbiddenJsHit = {
  chunk: string
  marker: string
}

export type ForbiddenCssHit = ForbiddenJsHit

export type PublicRouteBuildMetrics = {
  route: string
  sourcePath: string
  jsChunkCount: number
  jsRawBytes: number
  jsGzipBytes: number
  cssFileCount: number
  cssRawBytes: number
  cssGzipBytes: number
  forbiddenJsHits: ForbiddenJsHit[]
  forbiddenCssHits: ForbiddenCssHit[]
  forbiddenHtmlHits: string[]
}

export type LandingBuildMetrics = {
  htmlPath: string
  htmlRawBytes: number
  htmlGzipBytes: number
  jsChunkCount: number
  jsRawBytes: number
  jsGzipBytes: number
  cssFileCount: number
  cssRawBytes: number
  cssGzipBytes: number
  preloads: LandingPreloadTag[]
  hasSsrDemoIframe: boolean
  hasSsrLcpPicture: boolean
  forbiddenHtmlHits: string[]
  forbiddenJsHits: ForbiddenJsHit[]
  forbiddenCssHits: ForbiddenCssHit[]
  publicRoutes: PublicRouteBuildMetrics[]
}

function readAttr(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]+)"`, "i").exec(tag)
  return match ? match[1] : null
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

function resolvePrerenderedHomeHtmlPath(nextDir: string): string {
  const candidates = [
    join(nextDir, "server/app/(home).html"),
    join(nextDir, "server/app/index.html"),
  ]
  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    throw new Error(`Landing budget check failed: prerendered home HTML not found in ${candidates.join(" or ")}`)
  }
  return found
}

function measureStaticAssets(
  nextDir: string,
  urls: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
): { rawBytes: number; gzipBytes: number; forbiddenHits: ForbiddenJsHit[] } {
  let rawBytes = 0
  let gzipBytes = 0
  const forbiddenHits: ForbiddenJsHit[] = []
  for (const url of urls) {
    const assetPath = join(nextDir, url.replace(/^\/_next\//, ""))
    if (!existsSync(assetPath)) {
      throw new Error(`Landing budget check failed: referenced static asset missing on disk: ${assetPath}`)
    }
    const content = readFileSync(assetPath)
    rawBytes += content.length
    gzipBytes += gzipSync(content, { level: 9 }).length
    if (forbiddenSubstrings.length > 0) {
      const text = content.toString("utf8")
      for (const marker of forbiddenSubstrings) {
        if (text.includes(marker)) {
          forbiddenHits.push({ chunk: basename(assetPath), marker })
        }
      }
    }
  }
  return { rawBytes, gzipBytes, forbiddenHits }
}

function extractHtmlAssets(html: string): { scriptUrls: string[]; styleUrls: string[] } {
  const scriptUrls = [...new Set(
    [...html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"[^>]*>/gi)].map((m) => m[1]),
  )]
  const styleUrls = [...new Set(
    [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)]
      .map((m) => readAttr(m[0], "href"))
      .filter((href): href is string => Boolean(href && href.startsWith("/_next/static/"))),
  )]
  return { scriptUrls, styleUrls }
}

function extractClientReferenceManifestAssets(
  nextDir: string,
  sourcePath: string,
  text: string,
): { scriptUrls: string[]; styleUrls: string[] } {
  const sandbox: { globalThis: Record<string, unknown> } = { globalThis: {} }
  runInNewContext(text, sandbox, { timeout: 1_000 })
  const manifest = sandbox.globalThis.__RSC_MANIFEST
  const scriptUrls = new Set<string>()
  const styleUrls = new Set<string>()
  const seen = new WeakSet<object>()
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const normalized = value.replace(/^\/_next\//, "")
      if (normalized.startsWith("static/chunks/") && existsSync(join(nextDir, normalized))) {
        if (normalized.endsWith(".js")) scriptUrls.add(normalized)
        else if (normalized.endsWith(".css")) styleUrls.add(normalized)
      }
      return
    }
    if (!value || typeof value !== "object") return
    if (seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    for (const item of Object.values(value)) visit(item)
  }
  visit(manifest)
  if (scriptUrls.size === 0) {
    throw new Error(`Public route budget check failed: client-reference manifest yielded 0 JS chunks: ${sourcePath}`)
  }
  return { scriptUrls: [...scriptUrls], styleUrls: [...styleUrls] }
}

export function measurePublicRouteOutput(
  nextDir: string,
  entry: (typeof PUBLIC_ROUTE_BUDGETS)[number],
): PublicRouteBuildMetrics | null {
  const foundRel = entry.relPaths.find((rel) => existsSync(join(nextDir, rel)))
  if (!foundRel) {
    if (entry.optional) return null
    throw new Error(
      `Public route (${entry.route}) budget check failed: build output not found in ${entry.relPaths.map((rel) => join(nextDir, rel)).join(" or ")}`,
    )
  }

  const sourcePath = join(nextDir, foundRel)
  const text = readFileSync(sourcePath, "utf8")
  let scriptUrls: string[]
  let styleUrls: string[]
  if (entry.kind === "html") {
    ;({ scriptUrls, styleUrls } = extractHtmlAssets(text))
  } else {
    ;({ scriptUrls, styleUrls } = extractClientReferenceManifestAssets(nextDir, sourcePath, text))
  }

  const js = measureStaticAssets(nextDir, scriptUrls, entry.forbiddenInitialJsSubstrings)
  const css = measureStaticAssets(nextDir, styleUrls, entry.forbiddenInitialCssSubstrings ?? FORBIDDEN_PUBLIC_CSS_SUBSTRINGS)
  const forbiddenHtmlHits = entry.kind === "html"
    ? FORBIDDEN_PUBLIC_HTML_SUBSTRINGS.filter((marker) => text.includes(marker))
    : []

  return {
    route: entry.route,
    sourcePath,
    jsChunkCount: scriptUrls.length,
    jsRawBytes: js.rawBytes,
    jsGzipBytes: js.gzipBytes,
    cssFileCount: styleUrls.length,
    cssRawBytes: css.rawBytes,
    cssGzipBytes: css.gzipBytes,
    forbiddenJsHits: js.forbiddenHits,
    forbiddenCssHits: css.forbiddenHits,
    forbiddenHtmlHits,
  }
}

export function measureLandingBuildOutput(
  nextDir: string,
  options?: { includePublicRoutes?: boolean },
): LandingBuildMetrics {
  const htmlPath = resolvePrerenderedHomeHtmlPath(nextDir)
  const html = readFileSync(htmlPath, "utf8")
  const htmlBuffer = Buffer.from(html, "utf8")
  const headEnd = html.indexOf("</head>")
  const head = headEnd >= 0 ? html.slice(0, headEnd) : html

  const preloads: LandingPreloadTag[] = []
  for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0]
    if (readAttr(tag, "rel") !== "preload") continue
    const href = readAttr(tag, "href")
    if (!href) continue
    preloads.push({
      as: readAttr(tag, "as") ?? "",
      href,
      fetchPriority: readAttr(tag, "fetchPriority"),
    })
  }

  const { scriptUrls, styleUrls } = extractHtmlAssets(html)
  const js = measureStaticAssets(nextDir, scriptUrls, FORBIDDEN_PUBLIC_JS_SUBSTRINGS)
  const css = measureStaticAssets(nextDir, styleUrls, FORBIDDEN_PUBLIC_CSS_SUBSTRINGS)
  const hasSsrDemoIframe = /<iframe\b[^>]*\bsrc="\/demo(?:[?"#]|$)/i.test(html)
  const hasSsrLcpPicture = /<picture\b[^>]*>[\s\S]*?<source\b[^>]*media="\(prefers-color-scheme:\s*dark\)"[^>]*srcSet="\/landing\/typewriter-workspace-dark\.webp"[\s\S]*?<img\b[^>]*src="\/landing\/typewriter-workspace\.webp"[^>]*fetchPriority="high"[\s\S]*?<\/picture>/i.test(html)
  const forbiddenHtmlHits = FORBIDDEN_PUBLIC_HTML_SUBSTRINGS.filter((marker) => html.includes(marker))

  const includePublicRoutes = options?.includePublicRoutes ?? false
  const publicRoutes: PublicRouteBuildMetrics[] = []
  if (includePublicRoutes) {
    for (const entry of PUBLIC_ROUTE_BUDGETS) {
      const measured = measurePublicRouteOutput(nextDir, entry)
      if (measured) publicRoutes.push(measured)
    }
  }

  return {
    htmlPath,
    htmlRawBytes: htmlBuffer.length,
    htmlGzipBytes: gzipSync(htmlBuffer, { level: 9 }).length,
    jsChunkCount: scriptUrls.length,
    jsRawBytes: js.rawBytes,
    jsGzipBytes: js.gzipBytes,
    cssFileCount: styleUrls.length,
    cssRawBytes: css.rawBytes,
    cssGzipBytes: css.gzipBytes,
    preloads,
    hasSsrDemoIframe,
    hasSsrLcpPicture,
    forbiddenHtmlHits,
    forbiddenJsHits: js.forbiddenHits,
    forbiddenCssHits: css.forbiddenHits,
    publicRoutes,
  }
}

export function assertPublicRouteBudget(
  metrics: PublicRouteBuildMetrics,
  budget: PublicRouteAssetBudget,
): string[] {
  const violations: string[] = []
  if (metrics.jsChunkCount > budget.maxJsChunkCount) {
    violations.push(`[${metrics.route}] Initial JS chunk count ${metrics.jsChunkCount} exceeds ${budget.maxJsChunkCount}`)
  }
  if (metrics.jsRawBytes > budget.maxJsRawBytes) {
    violations.push(`[${metrics.route}] Initial JS raw size ${formatKiB(metrics.jsRawBytes)} exceeds ${formatKiB(budget.maxJsRawBytes)}`)
  }
  if (metrics.jsGzipBytes > budget.maxJsGzipBytes) {
    violations.push(`[${metrics.route}] Initial JS gzip size ${formatKiB(metrics.jsGzipBytes)} exceeds ${formatKiB(budget.maxJsGzipBytes)}`)
  }
  if (budget.maxCssFileCount !== undefined && metrics.cssFileCount > budget.maxCssFileCount) {
    violations.push(`[${metrics.route}] Initial CSS stylesheet count ${metrics.cssFileCount} exceeds ${budget.maxCssFileCount}`)
  }
  if (budget.maxCssRawBytes !== undefined && metrics.cssRawBytes > budget.maxCssRawBytes) {
    violations.push(`[${metrics.route}] Initial CSS raw size ${formatKiB(metrics.cssRawBytes)} exceeds ${formatKiB(budget.maxCssRawBytes)}`)
  }
  if (budget.maxCssGzipBytes !== undefined && metrics.cssGzipBytes > budget.maxCssGzipBytes) {
    violations.push(`[${metrics.route}] Initial CSS gzip size ${formatKiB(metrics.cssGzipBytes)} exceeds ${formatKiB(budget.maxCssGzipBytes)}`)
  }
  for (const hit of metrics.forbiddenJsHits) {
    violations.push(`[${metrics.route}] Forbidden vendor marker "${hit.marker}" leaked into initial JS chunk ${hit.chunk}`)
  }
  for (const hit of metrics.forbiddenCssHits) {
    violations.push(`[${metrics.route}] Forbidden CSS marker "${hit.marker}" leaked into initial CSS chunk ${hit.chunk}`)
  }
  for (const marker of metrics.forbiddenHtmlHits) {
    violations.push(`[${metrics.route}] Forbidden SSR HTML marker "${marker}" leaked into public document`)
  }
  return violations
}

export function assertLandingBuildBudget(
  metrics: LandingBuildMetrics,
  budget: LandingBuildBudget = LANDING_BUILD_BUDGET,
): void {
  const violations: string[] = []

  if (metrics.htmlRawBytes > budget.maxHtmlRawBytes) {
    violations.push(`SSR HTML raw size ${formatKiB(metrics.htmlRawBytes)} exceeds ${formatKiB(budget.maxHtmlRawBytes)}`)
  }
  if (metrics.htmlGzipBytes > budget.maxHtmlGzipBytes) {
    violations.push(`SSR HTML gzip size ${formatKiB(metrics.htmlGzipBytes)} exceeds ${formatKiB(budget.maxHtmlGzipBytes)}`)
  }
  if (metrics.jsChunkCount > budget.maxJsChunkCount) {
    violations.push(`Initial JS chunk count ${metrics.jsChunkCount} exceeds ${budget.maxJsChunkCount}`)
  }
  if (metrics.jsRawBytes > budget.maxJsRawBytes) {
    violations.push(`Initial JS raw size ${formatKiB(metrics.jsRawBytes)} exceeds ${formatKiB(budget.maxJsRawBytes)}`)
  }
  if (metrics.jsGzipBytes > budget.maxJsGzipBytes) {
    violations.push(`Initial JS gzip size ${formatKiB(metrics.jsGzipBytes)} exceeds ${formatKiB(budget.maxJsGzipBytes)}`)
  }
  if (metrics.cssFileCount > budget.maxCssFileCount) {
    violations.push(`Initial CSS stylesheet count ${metrics.cssFileCount} exceeds ${budget.maxCssFileCount}`)
  }
  if (metrics.cssRawBytes > budget.maxCssRawBytes) {
    violations.push(`Initial CSS raw size ${formatKiB(metrics.cssRawBytes)} exceeds ${formatKiB(budget.maxCssRawBytes)}`)
  }
  if (metrics.cssGzipBytes > budget.maxCssGzipBytes) {
    violations.push(`Initial CSS gzip size ${formatKiB(metrics.cssGzipBytes)} exceeds ${formatKiB(budget.maxCssGzipBytes)}`)
  }

  const imagePreloads = metrics.preloads.filter((tag) => tag.as === "image")
  if (imagePreloads.length > budget.maxImagePreloadCount) {
    violations.push(
      `<head> image preload count ${imagePreloads.length} exceeds ${budget.maxImagePreloadCount} (${imagePreloads.map((p) => p.href).join(", ")})`,
    )
  }

  for (const requiredHref of budget.requiredPreloadHrefs) {
    if (!metrics.preloads.some((tag) => tag.href === requiredHref)) {
      violations.push(`Missing required <head> preload for Hero LCP asset: ${requiredHref}`)
    }
  }

  for (const preload of metrics.preloads) {
    const forbidden = budget.forbiddenPreloadSubstrings.find((substr) => preload.href.includes(substr))
    if (forbidden) {
      violations.push(`Forbidden below-fold <head> preload detected (${forbidden}): ${preload.href}`)
    }
  }

  if (metrics.hasSsrDemoIframe) {
    violations.push("SSR HTML eagerly mounts <iframe src=\"/demo\">; keep it viewport-gated.")
  }

  if (!metrics.hasSsrLcpPicture) {
    violations.push("SSR HTML is missing the single-image Hero LCP <picture> with prefers-color-scheme dark source and fetchPriority=\"high\".")
  }

  for (const marker of metrics.forbiddenHtmlHits) {
    violations.push(`[/] Forbidden SSR HTML marker "${marker}" leaked into public document`)
  }

  for (const hit of metrics.forbiddenJsHits) {
    violations.push(`[/] Forbidden vendor marker "${hit.marker}" leaked into initial JS chunk ${hit.chunk}`)
  }
  for (const hit of metrics.forbiddenCssHits) {
    violations.push(`[/] Forbidden CSS marker "${hit.marker}" leaked into initial CSS chunk ${hit.chunk}`)
  }

  for (const routeMetrics of metrics.publicRoutes) {
    const routeBudget = PUBLIC_ROUTE_BUDGETS.find((entry) => entry.route === routeMetrics.route)
    if (routeBudget) {
      violations.push(...assertPublicRouteBudget(routeMetrics, routeBudget))
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Public route production build budget violated:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    )
  }
}

export function verifyLandingBudget(webRoot: string): LandingBuildMetrics {
  const nextDir = join(webRoot, ".next")
  const metrics = measureLandingBuildOutput(nextDir, { includePublicRoutes: true })
  assertLandingBuildBudget(metrics)
  return metrics
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const metrics = verifyLandingBudget(resolve(import.meta.dirname, ".."))
  const extra = metrics.publicRoutes
    .map((r) => `${r.route} JS ${r.jsChunkCount}ch ${formatKiB(r.jsGzipBytes)} gz / CSS ${r.cssFileCount}f ${formatKiB(r.cssGzipBytes)} gz`)
    .join(" | ")
  console.log(
    `Verified public route build budgets: / HTML ${formatKiB(metrics.htmlGzipBytes)} gz | JS ${metrics.jsChunkCount}ch ${formatKiB(metrics.jsGzipBytes)} gz | CSS ${metrics.cssFileCount}f ${formatKiB(metrics.cssGzipBytes)} gz | ${metrics.preloads.filter((p) => p.as === "image").length} preloads` +
      (extra ? ` || ${extra}` : "."),
  )
}
