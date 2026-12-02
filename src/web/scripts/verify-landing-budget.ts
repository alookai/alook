import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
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
}

// Calibrated to the optimized PR #1631 baseline with ~15–20% headroom so routine copy edits
// never flake while any real JS/CSS/preload leak immediately breaks the production build:
//   HTML: 223.5 KiB raw / 34.3 KiB gz
//   JS  : 25 chunks, 1,172.1 KiB raw / 380.6 KiB gz (pre-fix: 2,693 KiB raw / 817 KiB gz)
//   CSS : 4 files, 584.1 KiB raw / 96.7 KiB gz
//   Image preloads: 4 (Hero typewriter-workspace.webp + 3 tiny hero avatars; pre-fix: 10)
export const LANDING_BUILD_BUDGET: LandingBuildBudget = {
  maxHtmlRawBytes: 270 * 1024,
  maxHtmlGzipBytes: 45 * 1024,
  maxJsChunkCount: 30,
  maxJsRawBytes: 1350 * 1024,
  maxJsGzipBytes: 440 * 1024,
  maxCssFileCount: 6,
  maxCssRawBytes: 660 * 1024,
  maxCssGzipBytes: 115 * 1024,
  maxImagePreloadCount: 5,
  requiredPreloadHrefs: ["/landing/typewriter-workspace.webp"],
  forbiddenPreloadSubstrings: [
    "/usecases/",
    "/landing/values/",
    "/landing/posters/",
    "/alook.svg",
    "googletagmanager.com",
    "pbs.twimg.com",
  ],
}

export type LandingPreloadTag = {
  as: string
  href: string
  fetchPriority: string | null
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

function measureStaticAssets(nextDir: string, urls: readonly string[]): { rawBytes: number; gzipBytes: number } {
  let rawBytes = 0
  let gzipBytes = 0
  for (const url of urls) {
    const assetPath = join(nextDir, url.replace(/^\/_next\//, ""))
    if (!existsSync(assetPath)) {
      throw new Error(`Landing budget check failed: referenced static asset missing on disk: ${assetPath}`)
    }
    const content = readFileSync(assetPath)
    rawBytes += content.length
    gzipBytes += gzipSync(content, { level: 9 }).length
  }
  return { rawBytes, gzipBytes }
}

export function measureLandingBuildOutput(nextDir: string): LandingBuildMetrics {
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

  const scriptUrls = [...new Set(
    [...html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"[^>]*>/gi)].map((m) => m[1]),
  )]
  const styleUrls = [...new Set(
    [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)]
      .map((m) => readAttr(m[0], "href"))
      .filter((href): href is string => Boolean(href && href.startsWith("/_next/static/"))),
  )]

  const js = measureStaticAssets(nextDir, scriptUrls)
  const css = measureStaticAssets(nextDir, styleUrls)
  const hasSsrDemoIframe = /<iframe\b[^>]*\bsrc="\/demo(?:[?"#]|$)/i.test(html)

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
  }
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

  if (violations.length > 0) {
    throw new Error(
      `Landing page (/) production build budget violated:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    )
  }
}

export function verifyLandingBudget(webRoot: string): LandingBuildMetrics {
  const nextDir = join(webRoot, ".next")
  const metrics = measureLandingBuildOutput(nextDir)
  assertLandingBuildBudget(metrics)
  return metrics
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const metrics = verifyLandingBudget(resolve(import.meta.dirname, ".."))
  console.log(
    `Verified landing (/) build budget: HTML ${formatKiB(metrics.htmlGzipBytes)} gz | JS ${metrics.jsChunkCount} chunks ${formatKiB(metrics.jsGzipBytes)} gz | CSS ${metrics.cssFileCount} files ${formatKiB(metrics.cssGzipBytes)} gz | ${metrics.preloads.filter((p) => p.as === "image").length} image preloads.`,
  )
}
