import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { extractNextHtmlAssets, formatKiB, measureNextStaticAssets } from "../../scripts/budget-measure-helpers"
import { FORBIDDEN_PUBLIC_CSS_SUBSTRINGS, FORBIDDEN_PUBLIC_JS_SUBSTRINGS } from "../../scripts/verify-landing-budget"

export const BLOG_ASSET_PREFIX = "/blog-static"
const KiB = 1024

export type BlogRouteGroupBudget = {
  label: string
  target: { kind: "file"; relPath: string } | { kind: "dir"; relDir: string; minCount: number }
  maxCssFileCount: number
  maxCssRawBytes: number
  maxCssGzipBytes: number
  maxJsChunkCount: number
  maxJsRawBytes: number
  maxJsGzipBytes: number
  forbiddenInitialJsSubstrings: readonly string[]
  forbiddenInitialCssSubstrings: readonly string[]
}

export type BlogRouteMeasurement = {
  route: string
  cssFileCount: number
  cssRawBytes: number
  cssGzipBytes: number
  jsChunkCount: number
  jsRawBytes: number
  jsGzipBytes: number
  forbiddenJsHits: readonly { chunk: string; marker: string }[]
  forbiddenCssHits: readonly { chunk: string; marker: string }[]
}

function groupBudget(
  label: string,
  target: BlogRouteGroupBudget["target"],
  css: readonly [files: number, rawKiB: number, gzKiB: number],
  js: readonly [chunks: number, rawKiB: number, gzKiB: number],
): BlogRouteGroupBudget {
  return {
    label,
    target,
    maxCssFileCount: css[0],
    maxCssRawBytes: css[1] * KiB,
    maxCssGzipBytes: css[2] * KiB,
    maxJsChunkCount: js[0],
    maxJsRawBytes: js[1] * KiB,
    maxJsGzipBytes: js[2] * KiB,
    forbiddenInitialJsSubstrings: FORBIDDEN_PUBLIC_JS_SUBSTRINGS,
    forbiddenInitialCssSubstrings: FORBIDDEN_PUBLIC_CSS_SUBSTRINGS,
  }
}

/**
 * Calibrated to the decoupled blog/guides static export with ~15% routine headroom while
 * locking CSS raw <= 420 KiB and zero /c editor/community/Zod markers across all 110 public pages.
 */
export const BLOG_ROUTE_GROUP_BUDGETS: readonly BlogRouteGroupBudget[] = [
  groupBudget("/blog", { kind: "file", relPath: "blog.html" }, [6, 260, 55], [28, 1120, 365]),
  groupBudget("/blog/[slug]", { kind: "dir", relDir: "blog", minCount: 1 }, [6, 260, 55], [28, 1120, 365]),
  groupBudget("/usecases", { kind: "file", relPath: "usecases.html" }, [6, 380, 75], [28, 1120, 365]),
  groupBudget("/tutorials", { kind: "file", relPath: "tutorials.html" }, [6, 380, 75], [28, 1050, 345]),
  groupBudget("/usecases/[slug]", { kind: "dir", relDir: "usecases", minCount: 1 }, [8, 420, 80], [28, 1220, 400]),
  groupBudget("/tutorials/[slug]", { kind: "dir", relDir: "tutorials", minCount: 1 }, [8, 420, 80], [28, 1120, 365]),
]

function resolveGroupHtmlFiles(outRoot: string, group: BlogRouteGroupBudget): string[] {
  if (group.target.kind === "file") {
    const file = join(outRoot, group.target.relPath)
    if (!existsSync(file)) {
      throw new Error(`Blog budget check failed: missing exported HTML for ${group.label}: ${file}`)
    }
    return [group.target.relPath]
  }
  const { relDir, minCount } = group.target
  const dir = join(outRoot, relDir)
  if (!existsSync(dir)) {
    throw new Error(`Blog budget check failed: missing exported directory for ${group.label}: ${dir}`)
  }
  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith(".html"))
    .sort()
    .map((entry) => `${relDir}/${entry}`)
  if (files.length < minCount) {
    throw new Error(`Blog budget check failed: ${group.label} exported ${files.length} HTML files (min ${minCount})`)
  }
  return files
}

export function measureBlogExportRoute(
  outRoot: string,
  relHtmlPath: string,
  forbiddenJs: readonly string[],
  forbiddenCss: readonly string[],
): BlogRouteMeasurement {
  const html = readFileSync(join(outRoot, relHtmlPath), "utf8")
  const { scriptUrls, styleUrls } = extractNextHtmlAssets(html, BLOG_ASSET_PREFIX)
  const nextStaticRoot = join(outRoot, "_next")
  const js = measureNextStaticAssets(nextStaticRoot, scriptUrls, forbiddenJs, relHtmlPath, BLOG_ASSET_PREFIX)
  const css = measureNextStaticAssets(nextStaticRoot, styleUrls, forbiddenCss, relHtmlPath, BLOG_ASSET_PREFIX)
  return {
    route: `/${relHtmlPath.replace(/\.html$/, "")}`,
    cssFileCount: styleUrls.length,
    cssRawBytes: css.rawBytes,
    cssGzipBytes: css.gzipBytes,
    jsChunkCount: scriptUrls.length,
    jsRawBytes: js.rawBytes,
    jsGzipBytes: js.gzipBytes,
    forbiddenJsHits: js.forbiddenHits,
    forbiddenCssHits: css.forbiddenHits,
  }
}

export function verifyBlogBuildBudgets(
  blogRoot: string,
  groups: readonly BlogRouteGroupBudget[] = BLOG_ROUTE_GROUP_BUDGETS,
): BlogRouteMeasurement[] {
  const outRoot = resolve(blogRoot, "out")
  const failures: string[] = []
  const measurements: BlogRouteMeasurement[] = []

  for (const group of groups) {
    for (const relPath of resolveGroupHtmlFiles(outRoot, group)) {
      const m = measureBlogExportRoute(
        outRoot,
        relPath,
        group.forbiddenInitialJsSubstrings,
        group.forbiddenInitialCssSubstrings,
      )
      measurements.push(m)
      if (m.cssFileCount < 1) failures.push(`${m.route}: expected >= 1 CSS stylesheet under ${BLOG_ASSET_PREFIX} (0)`)
      if (m.jsChunkCount < 1) failures.push(`${m.route}: expected >= 1 JS chunk under ${BLOG_ASSET_PREFIX} (0)`)
      const checks: readonly [string, number, number, (n: number) => string][] = [
        ["CSS file count", m.cssFileCount, group.maxCssFileCount, String],
        ["CSS raw", m.cssRawBytes, group.maxCssRawBytes, formatKiB],
        ["CSS gzip", m.cssGzipBytes, group.maxCssGzipBytes, formatKiB],
        ["JS chunk count", m.jsChunkCount, group.maxJsChunkCount, String],
        ["JS raw", m.jsRawBytes, group.maxJsRawBytes, formatKiB],
        ["JS gzip", m.jsGzipBytes, group.maxJsGzipBytes, formatKiB],
      ]
      for (const [label, actual, max, fmt] of checks) {
        if (actual > max) failures.push(`${m.route}: ${label} ${fmt(actual)} > ${fmt(max)}`)
      }
      if (m.forbiddenJsHits.length > 0) {
        const list = m.forbiddenJsHits.map((h) => `${h.marker} (${h.chunk})`).join(", ")
        failures.push(`${m.route}: forbidden initial JS leaked: ${list}`)
      }
      if (m.forbiddenCssHits.length > 0) {
        const list = m.forbiddenCssHits.map((h) => `${h.marker} (${h.chunk})`).join(", ")
        failures.push(`${m.route}: forbidden initial CSS leaked: ${list}`)
      }
    }
  }

  if (failures.length > 0) throw new Error(`Blog public route bundle budget failed:\n  - ${failures.join("\n  - ")}`)
  return measurements
}
