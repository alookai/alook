import { existsSync, readFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { runInNewContext } from "node:vm"
import { gzipSync } from "node:zlib"

export type CommunityBuildBudget = {
  maxJsChunkCount: number
  maxJsRawBytes: number
  maxJsGzipBytes: number
  maxSingleJsChunkRawBytes: number
  maxCssFileCount: number
  maxCssRawBytes: number
  maxCssGzipBytes: number
  maxClientManifestJsRawBytes: number
  maxClientManifestJsGzipBytes: number
  forbiddenInitialJsSubstrings: readonly string[]
}

// Calibrated to the optimized `main` baseline with ~15-20% headroom so routine
// edits never flake while eager vendor leaks or shell chunk bloat fail builds:
//   /c, /c/me, /c/me/bots, /c/me/machines initial SSR scripts:
//     JS  : 19 chunks, 998.7 KiB raw / 322.5 KiB gz (max single chunk 228.3 KiB raw)
//     CSS : 3 files, 486.2 KiB raw / 70.8 KiB gz (pre-split: 522.1 KiB raw / 76.0 KiB gz)
//   /c & /c/[...path] client-reference-manifest JS:
//     JS  : 14 chunks, 460.8 KiB raw / 157.4 KiB gz
export const COMMUNITY_BUILD_BUDGET: CommunityBuildBudget = {
  maxJsChunkCount: 24,
  maxJsRawBytes: 1180 * 1024,
  maxJsGzipBytes: 385 * 1024,
  maxSingleJsChunkRawBytes: 280 * 1024,
  maxCssFileCount: 5,
  maxCssRawBytes: 560 * 1024,
  maxCssGzipBytes: 82 * 1024,
  maxClientManifestJsRawBytes: 560 * 1024,
  maxClientManifestJsGzipBytes: 190 * 1024,
  forbiddenInitialJsSubstrings: [
    "pdfjs-dist",
    "pdf.worker",
    "emoji-mart",
    "mermaid",
    "katex",
    "@shikijs",
    "react-easy-crop",
    "videojs",
  ],
}

export type CommunityRouteAssetMetrics = {
  route: string
  htmlPath: string
  jsChunkCount: number
  jsRawBytes: number
  jsGzipBytes: number
  maxSingleJsChunkName: string | null
  maxSingleJsChunkRawBytes: number
  cssFileCount: number
  cssRawBytes: number
  cssGzipBytes: number
  forbiddenJsHits: { chunk: string; marker: string }[]
}

export type CommunityClientManifestMetrics = {
  manifestPath: string
  jsChunkCount: number
  jsRawBytes: number
  jsGzipBytes: number
}

export type CommunityBuildMetrics = {
  routes: CommunityRouteAssetMetrics[]
  clientManifests: CommunityClientManifestMetrics[]
}

const COMMUNITY_PRERENDERED_ROUTES: readonly { route: string; htmlRel: string }[] = [
  { route: "/c", htmlRel: "server/app/c.html" },
  { route: "/c/me", htmlRel: "server/app/c/me.html" },
  { route: "/c/me/bots", htmlRel: "server/app/c/me/bots.html" },
  { route: "/c/me/machines", htmlRel: "server/app/c/me/machines.html" },
]

const COMMUNITY_CLIENT_MANIFESTS: readonly string[] = [
  "server/app/c/page_client-reference-manifest.js",
  "server/app/c/[...path]/page_client-reference-manifest.js",
]

function readAttr(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]+)"`, "i").exec(tag)
  return match ? match[1] : null
}

function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

function measureStaticChunks(
  nextDir: string,
  urls: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
): {
  rawBytes: number
  gzipBytes: number
  maxSingleName: string | null
  maxSingleRawBytes: number
  forbiddenHits: { chunk: string; marker: string }[]
} {
  let rawBytes = 0
  let gzipBytes = 0
  let maxSingleName: string | null = null
  let maxSingleRawBytes = 0
  const forbiddenHits: { chunk: string; marker: string }[] = []

  for (const url of urls) {
    const rel = url.replace(/^\/_next\//, "")
    const assetPath = join(nextDir, rel)
    if (!existsSync(assetPath)) {
      throw new Error(`Community (/c) budget check failed: referenced static asset missing on disk: ${assetPath}`)
    }
    const content = readFileSync(assetPath)
    rawBytes += content.length
    gzipBytes += gzipSync(content, { level: 9 }).length
    if (content.length > maxSingleRawBytes) {
      maxSingleRawBytes = content.length
      maxSingleName = basename(assetPath)
    }
    if (forbiddenSubstrings.length > 0) {
      const text = content.toString("utf8")
      for (const marker of forbiddenSubstrings) {
        if (text.includes(marker)) {
          forbiddenHits.push({ chunk: basename(assetPath), marker })
        }
      }
    }
  }

  return { rawBytes, gzipBytes, maxSingleName, maxSingleRawBytes, forbiddenHits }
}

function extractClientReferenceManifestJsChunks(
  nextDir: string,
  manifestPath: string,
  text: string,
): string[] {
  const sandbox: { globalThis: Record<string, unknown> } = { globalThis: {} }
  runInNewContext(text, sandbox, { timeout: 1_000 })
  const manifest = sandbox.globalThis.__RSC_MANIFEST
  const chunks = new Set<string>()
  const seen = new WeakSet<object>()
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const normalized = value.replace(/^\/_next\//, "")
      if (normalized.startsWith("static/chunks/") && normalized.endsWith(".js") && existsSync(join(nextDir, normalized))) {
        chunks.add(normalized)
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
  if (chunks.size === 0) {
    throw new Error(`Community (/c) budget check failed: client-reference manifest yielded 0 JS chunks: ${manifestPath}`)
  }
  return [...chunks]
}

export function measureCommunityBuildOutput(
  nextDir: string,
  budget: Pick<CommunityBuildBudget, "forbiddenInitialJsSubstrings"> = COMMUNITY_BUILD_BUDGET,
): CommunityBuildMetrics {
  const routes: CommunityRouteAssetMetrics[] = []
  for (const entry of COMMUNITY_PRERENDERED_ROUTES) {
    const htmlPath = join(nextDir, entry.htmlRel)
    if (!existsSync(htmlPath)) {
      throw new Error(`Community (/c) budget check failed: prerendered HTML missing on disk: ${htmlPath}`)
    }
    const html = readFileSync(htmlPath, "utf8")
    const scriptUrls = [...new Set(
      [...html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+\.js)"[^>]*>/gi)].map((m) => m[1]),
    )]
    const styleUrls = [...new Set(
      [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)]
        .map((m) => readAttr(m[0], "href"))
        .filter((href): href is string => Boolean(href && href.startsWith("/_next/static/"))),
    )]

    const js = measureStaticChunks(nextDir, scriptUrls, budget.forbiddenInitialJsSubstrings)
    const css = measureStaticChunks(nextDir, styleUrls)

    routes.push({
      route: entry.route,
      htmlPath,
      jsChunkCount: scriptUrls.length,
      jsRawBytes: js.rawBytes,
      jsGzipBytes: js.gzipBytes,
      maxSingleJsChunkName: js.maxSingleName,
      maxSingleJsChunkRawBytes: js.maxSingleRawBytes,
      cssFileCount: styleUrls.length,
      cssRawBytes: css.rawBytes,
      cssGzipBytes: css.gzipBytes,
      forbiddenJsHits: js.forbiddenHits,
    })
  }

  const clientManifests: CommunityClientManifestMetrics[] = []
  for (const manifestRel of COMMUNITY_CLIENT_MANIFESTS) {
    const manifestPath = join(nextDir, manifestRel)
    if (!existsSync(manifestPath)) continue
    const text = readFileSync(manifestPath, "utf8")
    const chunks = extractClientReferenceManifestJsChunks(nextDir, manifestPath, text)
    const js = measureStaticChunks(nextDir, chunks)
    clientManifests.push({
      manifestPath: manifestRel,
      jsChunkCount: chunks.length,
      jsRawBytes: js.rawBytes,
      jsGzipBytes: js.gzipBytes,
    })
  }

  return { routes, clientManifests }
}

export function assertCommunityBuildBudget(
  metrics: CommunityBuildMetrics,
  budget: CommunityBuildBudget = COMMUNITY_BUILD_BUDGET,
): void {
  const violations: string[] = []

  for (const route of metrics.routes) {
    if (route.jsChunkCount > budget.maxJsChunkCount) {
      violations.push(`[${route.route}] Initial JS chunk count ${route.jsChunkCount} exceeds ${budget.maxJsChunkCount}`)
    }
    if (route.jsRawBytes > budget.maxJsRawBytes) {
      violations.push(`[${route.route}] Initial JS raw size ${formatKiB(route.jsRawBytes)} exceeds ${formatKiB(budget.maxJsRawBytes)}`)
    }
    if (route.jsGzipBytes > budget.maxJsGzipBytes) {
      violations.push(`[${route.route}] Initial JS gzip size ${formatKiB(route.jsGzipBytes)} exceeds ${formatKiB(budget.maxJsGzipBytes)}`)
    }
    if (route.maxSingleJsChunkRawBytes > budget.maxSingleJsChunkRawBytes) {
      violations.push(
        `[${route.route}] Largest initial JS chunk ${route.maxSingleJsChunkName ?? "unknown"} (${formatKiB(route.maxSingleJsChunkRawBytes)}) exceeds ${formatKiB(budget.maxSingleJsChunkRawBytes)}`,
      )
    }
    if (route.cssFileCount > budget.maxCssFileCount) {
      violations.push(`[${route.route}] Initial CSS stylesheet count ${route.cssFileCount} exceeds ${budget.maxCssFileCount}`)
    }
    if (route.cssRawBytes > budget.maxCssRawBytes) {
      violations.push(`[${route.route}] Initial CSS raw size ${formatKiB(route.cssRawBytes)} exceeds ${formatKiB(budget.maxCssRawBytes)}`)
    }
    if (route.cssGzipBytes > budget.maxCssGzipBytes) {
      violations.push(`[${route.route}] Initial CSS gzip size ${formatKiB(route.cssGzipBytes)} exceeds ${formatKiB(budget.maxCssGzipBytes)}`)
    }
    for (const hit of route.forbiddenJsHits) {
      violations.push(`[${route.route}] Lazy-only vendor marker "${hit.marker}" leaked into initial JS chunk ${hit.chunk}`)
    }
  }

  for (const manifest of metrics.clientManifests) {
    if (manifest.jsRawBytes > budget.maxClientManifestJsRawBytes) {
      violations.push(
        `[${manifest.manifestPath}] Client-reference manifest JS raw size ${formatKiB(manifest.jsRawBytes)} exceeds ${formatKiB(budget.maxClientManifestJsRawBytes)}`,
      )
    }
    if (manifest.jsGzipBytes > budget.maxClientManifestJsGzipBytes) {
      violations.push(
        `[${manifest.manifestPath}] Client-reference manifest JS gzip size ${formatKiB(manifest.jsGzipBytes)} exceeds ${formatKiB(budget.maxClientManifestJsGzipBytes)}`,
      )
    }
  }

  if (violations.length > 0) {
    throw new Error(
      `Community (/c) production build budget violated:\n${violations.map((v) => `  - ${v}`).join("\n")}`,
    )
  }
}

export function verifyCommunityBudget(webRoot: string): CommunityBuildMetrics {
  const nextDir = join(webRoot, ".next")
  const metrics = measureCommunityBuildOutput(nextDir)
  assertCommunityBuildBudget(metrics)
  return metrics
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const metrics = verifyCommunityBudget(resolve(import.meta.dirname, ".."))
  const primary = metrics.routes[0]
  const manifest = metrics.clientManifests[0]
  console.log(
    `Verified community (/c) build budget (${metrics.routes.length} routes): JS ${primary.jsChunkCount} chunks ${formatKiB(primary.jsRawBytes)} raw / ${formatKiB(primary.jsGzipBytes)} gz (max chunk ${formatKiB(primary.maxSingleJsChunkRawBytes)}) | CSS ${primary.cssFileCount} files ${formatKiB(primary.cssRawBytes)} raw` +
      (manifest ? ` | client-manifest ${manifest.jsChunkCount} chunks ${formatKiB(manifest.jsRawBytes)} raw / ${formatKiB(manifest.jsGzipBytes)} gz.` : "."),
  )
}
