import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  extractClientReferenceManifestAssets,
  extractNextHtmlAssets,
  formatKiB,
  measureNextStaticAssets,
} from "./budget-measure-helpers"
import { extractCommunityAuthenticatedEntryAssets } from "./community-entry-assets"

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
  maxAuthenticatedEntryJsChunkCount: number
  maxAuthenticatedEntryJsRawBytes: number
  maxAuthenticatedEntryJsGzipBytes: number
  allowMissingAuthenticatedEntry?: boolean
  forbiddenInitialJsSubstrings: readonly string[]
  forbiddenAuthenticatedEntryJsSubstrings?: readonly string[]
}

// Calibrated to the optimized `main` baseline with realistic headroom (~10% on Wave 2) so routine
// edits never flake while eager vendor leaks or shell/Wave-2 chunk bloat fail builds:
//   /c, /c/me, /c/me/bots, /c/me/machines initial SSR scripts (Wave 1):
//     JS  : 13 chunks, 1,007.2 KiB raw / 323.4 KiB gz (max single chunk 228.5 KiB raw)
//     CSS : 3 files, 514.8 KiB raw
//   /c & /c/[...path] client-reference-manifest JS:
//     JS  : 9 chunks, 468.6 KiB raw / 157.4 KiB gz
//   /c authenticated entry (Wave 2):
//     JS  : 28 chunks, 4,369.2 KiB raw / 1,347.6 KiB gz (0 drizzle-orm / SQLiteTable / mermaidAPI / katex-html)
export const COMMUNITY_BUILD_BUDGET: CommunityBuildBudget = {
  maxJsChunkCount: 19,
  maxJsRawBytes: 1180 * 1024,
  maxJsGzipBytes: 385 * 1024,
  maxSingleJsChunkRawBytes: 280 * 1024,
  maxCssFileCount: 5,
  maxCssRawBytes: 560 * 1024,
  maxCssGzipBytes: 82 * 1024,
  maxClientManifestJsRawBytes: 560 * 1024,
  maxClientManifestJsGzipBytes: 190 * 1024,
  maxAuthenticatedEntryJsChunkCount: 31,
  maxAuthenticatedEntryJsRawBytes: 4800 * 1024,
  maxAuthenticatedEntryJsGzipBytes: 1485 * 1024,
  forbiddenInitialJsSubstrings: [
    "pdfjs-dist",
    "pdf.worker",
    "emoji-mart",
    "mermaid",
    "katex",
    "@shikijs",
    "react-easy-crop",
    "videojs",
    "drizzle-orm",
    "SQLiteTable",
  ],
  // Note: Streamdown core legitimately contains "mermaid" (UI attributes), "katex" (remend
  // incomplete-syntax optionKey), and ".katex-mathml" (table-copy DOM selector), so Wave 2 checks
  // the vendor engine markers "mermaidAPI", "katex-html", and "KaTeX parse error" (all stay
  // lazy-loaded behind message-body-full / dynamic import).
  forbiddenAuthenticatedEntryJsSubstrings: [
    "drizzle-orm",
    "SQLiteTable",
    "pdfjs-dist",
    "pdf.worker",
    "emoji-mart",
    "mermaidAPI",
    "katex-html",
    "KaTeX parse error",
    "@shikijs",
    "react-easy-crop",
    "videojs",
    "IN_HEAD_NO_SCRIPT",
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

export type CommunityAuthenticatedEntryMetrics = {
  jsChunkCount: number
  cssFileCount: number
  jsRawBytes: number
  jsGzipBytes: number
  forbiddenJsHits: { chunk: string; marker: string }[]
}

export type CommunityBuildMetrics = {
  routes: CommunityRouteAssetMetrics[]
  clientManifests: CommunityClientManifestMetrics[]
  authenticatedEntry: CommunityAuthenticatedEntryMetrics | null
}

const COMMUNITY_PRERENDERED_ROUTES: readonly { route: string; htmlRel: string }[] = [
  { route: "/c", htmlRel: "server/app/c.html" },
  { route: "/c/me", htmlRel: "server/app/c/me.html" },
  { route: "/c/me/bots", htmlRel: "server/app/c/me/bots.html" },
  { route: "/c/me/machines", htmlRel: "server/app/c/me/machines.html" },
]

const COMMUNITY_CLIENT_MANIFESTS: readonly string[] = [
  "server/app/c/page_client-reference-manifest.js",
]

const measureStaticChunks = (
  nextDir: string,
  urls: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
) => measureNextStaticAssets(nextDir, urls, forbiddenSubstrings, "Community (/c)")

export function measureCommunityBuildOutput(
  nextDir: string,
  budget: Pick<CommunityBuildBudget, "forbiddenInitialJsSubstrings" | "forbiddenAuthenticatedEntryJsSubstrings"> = COMMUNITY_BUILD_BUDGET,
): CommunityBuildMetrics {
  const routes: CommunityRouteAssetMetrics[] = []
  let primaryScriptUrls: string[] = []
  for (const entry of COMMUNITY_PRERENDERED_ROUTES) {
    const htmlPath = join(nextDir, entry.htmlRel)
    if (!existsSync(htmlPath)) {
      throw new Error(`Community (/c) budget check failed: prerendered HTML missing on disk: ${htmlPath}`)
    }
    const html = readFileSync(htmlPath, "utf8")
    const { scriptUrls, styleUrls } = extractNextHtmlAssets(html)
    if (entry.route === "/c") primaryScriptUrls = scriptUrls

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
    const { scriptUrls: chunks } = extractClientReferenceManifestAssets(nextDir, manifestPath, text, "Community (/c)")
    const js = measureStaticChunks(nextDir, chunks)
    clientManifests.push({
      manifestPath: manifestRel,
      jsChunkCount: chunks.length,
      jsRawBytes: js.rawBytes,
      jsGzipBytes: js.gzipBytes,
    })
  }

  const entryResult = extractCommunityAuthenticatedEntryAssets(nextDir, primaryScriptUrls)
  let authenticatedEntry: CommunityAuthenticatedEntryMetrics | null = null
  if (entryResult.assets.length > 0) {
    const entryJsUrls = entryResult.assets.filter((url) => url.endsWith(".js"))
    const entryCssUrls = entryResult.assets.filter((url) => url.endsWith(".css"))
    const entryJs = measureStaticChunks(
      nextDir,
      entryJsUrls,
      budget.forbiddenAuthenticatedEntryJsSubstrings ?? COMMUNITY_BUILD_BUDGET.forbiddenAuthenticatedEntryJsSubstrings,
    )
    authenticatedEntry = {
      jsChunkCount: entryJsUrls.length,
      cssFileCount: entryCssUrls.length,
      jsRawBytes: entryJs.rawBytes,
      jsGzipBytes: entryJs.gzipBytes,
      forbiddenJsHits: entryJs.forbiddenHits,
    }
  }

  return { routes, clientManifests, authenticatedEntry }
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

  if (!metrics.authenticatedEntry) {
    if (!budget.allowMissingAuthenticatedEntry) {
      violations.push(
        "[/c authenticated entry] Wave 2 authenticated entry assets could not be extracted (0 chunks found); failing closed",
      )
    }
  } else {
    if (metrics.authenticatedEntry.jsChunkCount > budget.maxAuthenticatedEntryJsChunkCount) {
      violations.push(
        `[/c authenticated entry] Wave 2 JS chunk count ${metrics.authenticatedEntry.jsChunkCount} exceeds ${budget.maxAuthenticatedEntryJsChunkCount}`,
      )
    }
    if (metrics.authenticatedEntry.jsRawBytes > budget.maxAuthenticatedEntryJsRawBytes) {
      violations.push(
        `[/c authenticated entry] Wave 2 JS raw size ${formatKiB(metrics.authenticatedEntry.jsRawBytes)} exceeds ${formatKiB(budget.maxAuthenticatedEntryJsRawBytes)}`,
      )
    }
    if (metrics.authenticatedEntry.jsGzipBytes > budget.maxAuthenticatedEntryJsGzipBytes) {
      violations.push(
        `[/c authenticated entry] Wave 2 JS gzip size ${formatKiB(metrics.authenticatedEntry.jsGzipBytes)} exceeds ${formatKiB(budget.maxAuthenticatedEntryJsGzipBytes)}`,
      )
    }
    for (const hit of metrics.authenticatedEntry.forbiddenJsHits) {
      violations.push(
        `[/c authenticated entry] Forbidden vendor/server marker "${hit.marker}" leaked into Wave 2 JS chunk ${hit.chunk}`,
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
  const entry = metrics.authenticatedEntry
  console.log(
    `Verified community (/c) build budget (${metrics.routes.length} routes): JS ${primary.jsChunkCount} chunks ${formatKiB(primary.jsRawBytes)} raw / ${formatKiB(primary.jsGzipBytes)} gz (max chunk ${formatKiB(primary.maxSingleJsChunkRawBytes)}) | CSS ${primary.cssFileCount} files ${formatKiB(primary.cssRawBytes)} raw` +
      (manifest ? ` | client-manifest ${manifest.jsChunkCount} chunks ${formatKiB(manifest.jsRawBytes)} raw / ${formatKiB(manifest.jsGzipBytes)} gz` : "") +
      (entry ? ` | wave-2 entry ${entry.jsChunkCount} js + ${entry.cssFileCount} css ${formatKiB(entry.jsRawBytes)} raw / ${formatKiB(entry.jsGzipBytes)} gz.` : "."),
  )
}
