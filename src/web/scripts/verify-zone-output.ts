import { existsSync, readFileSync, readdirSync } from "node:fs"
import { basename, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { isValidReleaseVersion } from "../src/lib/service-worker/business-upgrade"
import { stepGuides } from "../src/lib/step-guides";
import { useCases } from "../src/lib/usecases";

type AppPathsManifest = Record<string, string>
type RoutesManifest = {
  redirects: Array<{ source: string; destination: string }>
  rewrites: { beforeFiles: Array<{ source: string; destination: string }> }
}
type PrerenderManifest = { routes: Record<string, unknown> }

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export function verifyZoneManifests(args: {
  mainAppPaths: AppPathsManifest
  mainRoutes: RoutesManifest
  blogAppPaths: AppPathsManifest
  blogRoutes: RoutesManifest
  blogPrerender: PrerenderManifest
  postSlugs: string[]
  guideSlugs?: string[]
  useCaseSlugs?: string[]
}): void {
  const mainRoutes = Object.keys(args.mainAppPaths)
  assert(
    mainRoutes.every((route) => !route.startsWith("/blog") && !route.startsWith("/og/blog") && !route.startsWith("/guides/") && !route.startsWith("/tutorials/") && !route.startsWith("/usecases")),
    "Main Next output still owns a Blog route",
  )
  assert(
    args.mainRoutes.redirects.every(({ source, destination }) => (
      !source.startsWith("/blog") && !destination.startsWith("/blog")
    )),
    "Main Next output still owns a Blog redirect",
  )

  const blogRoutes = Object.keys(args.blogAppPaths)
  for (const required of [
    "/blog/(index)/page",
    "/tutorials/page",
    "/tutorials/[slug]/page",
    "/usecases/page",
    "/usecases/[slug]/page",
    "/blog/[slug]/page",
    "/blog/feed.xml/route",
    "/og/blog/[slug]/route",
    "/internal/blog-discovery/route",
  ]) {
    assert(blogRoutes.includes(required), `Blog Next output is missing ${required}`)
  }
  assert(
    blogRoutes.every((route) => (
      route === "/tutorials/page" || route === "/tutorials/[slug]/page" ||
      route === "/usecases/page" || route === "/usecases/[slug]/page" ||
      route.startsWith("/blog") ||
      route.startsWith("/og/blog") ||
      route.startsWith("/internal/blog-discovery") ||
      route.startsWith("/_")
    )),
    "Blog Next output contains a main-owned route",
  )
  assert(
    args.blogRoutes.rewrites.beforeFiles.some(({ source, destination }) => (
      source === "/blog-static/_next/:path+" && destination === "/_next/:path+"
    )),
    "Blog asset-prefix rewrite is missing",
  )

  const prerendered = new Set(Object.keys(args.blogPrerender.routes))
  for (const slug of args.guideSlugs ?? []) {
    assert(prerendered.has(`/tutorials/${slug}`), `Blog output is missing step guide ${slug}`)
  }
  for (const slug of args.useCaseSlugs ?? []) {
    assert(prerendered.has(`/usecases/${slug}`), `Blog output is missing use case ${slug}`)
  }
  for (const slug of args.postSlugs) {
    assert(prerendered.has(`/blog/${slug}`), `Blog output is missing published post ${slug}`)
  }
}

function assertIngressAbsent(paths: string[]): void {
  for (const path of paths) {
    if (!existsSync(path)) continue
    const contents = readFileSync(path, "utf8")
    assert(!contents.includes("dev-zone-ingress"), `Production artifact bundles dev ingress: ${path}`)
  }
}

function assertNoSourceMapsInOutput(outputDir: string, label: string): void {
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".map")) found.push(relative(outputDir, full))
    }
  }
  walk(outputDir)
  assert(found.length === 0, `${label} must not contain source map files: ${found.join(", ")}`)
}

export function verifyZoneOutput(webRoot: string): void {
  const mainNext = join(webRoot, ".next")
  const mainOut = join(webRoot, "out")
  const blogNext = join(webRoot, "blog/.next")
  const blogOut = join(webRoot, "blog/out")
  for (const path of [mainNext, mainOut, blogNext, blogOut]) {
    assert(existsSync(path), `Required build output is missing: ${path}`)
  }

  const postSlugs = readdirSync(join(webRoot, "blog/src/content"))
    .filter((file) => file.endsWith(".mdx"))
    .map((file) => basename(file, ".mdx"))

  verifyZoneManifests({
    mainAppPaths: readJson(join(mainNext, "server/app-paths-manifest.json")),
    mainRoutes: readJson(join(mainNext, "routes-manifest.json")),
    blogAppPaths: readJson(join(blogNext, "server/app-paths-manifest.json")),
    blogRoutes: readJson(join(blogNext, "routes-manifest.json")),
    blogPrerender: readJson(join(blogNext, "prerender-manifest.json")),
    postSlugs,
    guideSlugs: stepGuides.map((guide) => guide.slug),
    useCaseSlugs: useCases.map((useCase) => useCase.slug),
  })

  assert(!existsSync(join(webRoot, "public/blog")), "Main public tree still contains Blog assets")
  assert(!existsSync(join(mainNext, "server/app/blog")), "Main server bundle still contains Blog")
  assert(!existsSync(join(mainOut, "blog")), "Main static export still contains Blog")
  assert(!existsSync(join(mainOut, "sitemap.xml")), "Main static export must not emit static sitemap.xml")
  assert(!existsSync(join(mainOut, "llms.txt")), "Main static export must not emit static llms.txt")
  assert(existsSync(join(mainOut, "index.html")), "Main static export is missing index.html")
  assert(existsSync(join(mainOut, "c.html")), "Main static export is missing c.html")
  assert(existsSync(join(mainOut, "c/invite-shell.html")), "Main static export is missing c/invite-shell.html")
  assert(existsSync(join(mainOut, "sw.js")), "Main static export is missing sw.js")
  assert(existsSync(join(mainOut, "version.json")), "Main static export is missing version.json")
  const expectedBuildId = readFileSync(join(mainNext, "BUILD_ID"), "utf8").trim()
  const expectedDaemonVersion = readJson<{ version?: unknown }>(resolve(webRoot, "../daemon/package.json")).version
  assert(isValidReleaseVersion(expectedDaemonVersion), "Daemon package version is missing or invalid")
  const stagedVersion = readJson<{ schemaVersion?: unknown; buildId?: unknown; latestDaemonVersion?: unknown }>(join(mainOut, "version.json"))
  assert(
    stagedVersion.schemaVersion === BUSINESS_SCHEMA_VERSION
      && stagedVersion.buildId === expectedBuildId
      && stagedVersion.latestDaemonVersion === expectedDaemonVersion,
    "Main static export version.json does not match BUSINESS_SCHEMA_VERSION, .next/BUILD_ID, or daemon package version",
  )
  assert(existsSync(join(mainOut, "community-shell")), "Main static export is missing community-shell")
  assert(existsSync(join(blogOut, "blog.html")), "Blog static export is missing blog.html")
  assert(existsSync(join(blogOut, "404.html")), "Blog static export is missing 404.html")
  assert(existsSync(join(blogOut, "blog/feed.xml")), "Blog static export is missing blog/feed.xml")
  assert(existsSync(join(blogOut, "BUILD_ID")), "Blog static export is missing BUILD_ID")
  assert(existsSync(join(blogOut, ".assetsignore")), "Blog static export is missing .assetsignore")
  assert(!existsSync(join(blogOut, "internal")), "Blog static export must not retain public out/internal/")
  assert(existsSync(join(blogOut, "_internal/blog-build-id.js")), "Blog static export is missing _internal/blog-build-id.js")
  assert(existsSync(join(blogOut, "_internal/blog-discovery-manifest.js")), "Blog static export is missing _internal/blog-discovery-manifest.js")
  assert(existsSync(join(blogOut, "_internal/blog-og-routes.js")), "Blog static export is missing _internal/blog-og-routes.js")
  assert(existsSync(join(blogOut, "_next/static")), "Blog static chunks are missing")
  assert(existsSync(join(blogOut, "blog-static/_next/static")), "Blog prefixed static chunks are missing")
  assert(existsSync(join(blogOut, "blog")), "Blog post assets are missing")
  assert(existsSync(join(blogOut, "og/blog")), "Blog pregenerated OG images are missing")
  for (const slug of postSlugs) {
    assert(existsSync(join(blogOut, "og/blog", slug)), `Blog pregenerated OG image is missing: ${slug}`)
  }
  for (const asset of ["alook.svg", "apple-touch-icon.png", "favicon.ico", "icon-192.png", "fonts/dm-sans-600.ttf"]) {
    assert(existsSync(join(blogOut, asset)), `Staged Blog asset is missing: ${asset}`)
  }

  assertNoSourceMapsInOutput(mainOut, "Main static export")
  assertNoSourceMapsInOutput(blogOut, "Blog static export")

  assertIngressAbsent([
    join(webRoot, "custom-worker.ts"),
    join(webRoot, "blog/custom-worker.ts"),
    resolve(webRoot, "../app/bundled/web/custom-worker.ts"),
  ])
}

const scriptPath = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  verifyZoneOutput(resolve(import.meta.dirname, ".."))
  console.log("Verified independent main and Blog production outputs.")
}
