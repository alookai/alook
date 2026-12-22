import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { stepGuides } from "../src/lib/step-guides"
import { useCases } from "../src/lib/usecases"
import { verifyZoneManifests, verifyZoneOutput } from "./verify-zone-output"

const mainRoutes = {
  redirects: [],
  rewrites: { beforeFiles: [] },
}
const blogRoutes = {
  redirects: [{ source: "/blog/old", destination: "/blog/new" }],
  rewrites: {
    beforeFiles: [{ source: "/blog-static/_next/:path+", destination: "/_next/:path+" }],
  },
}
const blogAppPaths = {
  "/tutorials/page": "tutorials.js",
  "/tutorials/[slug]/page": "step-guide.js",
  "/usecases/page": "usecases.js",
  "/usecases/[slug]/page": "usecase.js",
  "/_not-found/page": "not-found.js",
  "/blog/(index)/page": "index.js",
  "/blog/[slug]/page": "post.js",
  "/blog/feed.xml/route": "feed.js",
  "/og/blog/[slug]/route": "og.js",
  "/internal/blog-discovery/route": "manifest.js",
}

describe("zone output verifier", () => {
  it("requires every registered tutorial to be prerendered", () => {
    const fixture = { mainAppPaths: { "/(home)/page": "home.js" }, mainRoutes, blogAppPaths, blogRoutes, blogPrerender: { routes: {} }, postSlugs: [], guideSlugs: ["two-agents"] };
    expect(() => verifyZoneManifests(fixture)).toThrow("missing step guide two-agents");
    expect(() => verifyZoneManifests({ ...fixture, blogPrerender: { routes: { "/tutorials/two-agents": {} } } })).not.toThrow();
  })

  it("requires every registered use case to be prerendered", () => {
    const fixture = { mainAppPaths: { "/(home)/page": "home.js" }, mainRoutes, blogAppPaths, blogRoutes, blogPrerender: { routes: {} }, postSlugs: [], useCaseSlugs: ["review"] };
    expect(() => verifyZoneManifests(fixture)).toThrow("missing use case review");
    expect(() => verifyZoneManifests({ ...fixture, blogPrerender: { routes: { "/usecases/review": {} } } })).not.toThrow();
  })

  it("accepts disjoint main and Blog route inventories", () => {
    expect(() => verifyZoneManifests({
      mainAppPaths: { "/(home)/page": "home.js", "/api/health/route": "health.js" },
      mainRoutes,
      blogAppPaths,
      blogRoutes,
      blogPrerender: { routes: { "/blog/post-one": {} } },
      postSlugs: ["post-one"],
    })).not.toThrow()
  })

  it("rejects Blog ownership in the main output", () => {
    expect(() => verifyZoneManifests({
      mainAppPaths: { "/blog/page": "blog.js" },
      mainRoutes,
      blogAppPaths,
      blogRoutes,
      blogPrerender: { routes: { "/blog/post-one": {} } },
      postSlugs: ["post-one"],
    })).toThrow("Main Next output still owns a Blog route")
  })

  it("rejects main-owned routes in the Blog output", () => {
    expect(() => verifyZoneManifests({
      mainAppPaths: { "/(home)/page": "home.js" },
      mainRoutes,
      blogAppPaths: { ...blogAppPaths, "/api/health/route": "health.js" },
      blogRoutes,
      blogPrerender: { routes: { "/blog/post-one": {} } },
      postSlugs: ["post-one"],
    })).toThrow("Blog Next output contains a main-owned route")
  })
})

describe("verifyZoneOutput version.json contract", () => {
  const tempDirs: string[] = []
  afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  function buildOutputFixture(versionPayload: Record<string, unknown>, daemonVersion = "0.1.105") {
    const workspace = mkdtempSync(join(tmpdir(), "alook-zone-verify-"))
    tempDirs.push(workspace)
    const webRoot = join(workspace, "web")
    const blogPrerenderRoutes: Record<string, unknown> = { "/blog/post-one": {} }
    for (const guide of stepGuides) blogPrerenderRoutes[`/tutorials/${guide.slug}`] = {}
    for (const useCase of useCases) blogPrerenderRoutes[`/usecases/${useCase.slug}`] = {}

    for (const dir of [
      join(workspace, "daemon"),
      join(webRoot, ".next/server"),
      join(webRoot, "out/c"),
      join(webRoot, "out/community-shell"),
      join(webRoot, "blog/.next/server"),
      join(webRoot, "blog/src/content"),
      join(webRoot, "blog/out/_internal"),
      join(webRoot, "blog/out/_next/static"),
      join(webRoot, "blog/out/blog-static/_next/static"),
      join(webRoot, "blog/out/blog"),
      join(webRoot, "blog/out/og/blog"),
      join(webRoot, "blog/out/fonts"),
    ]) mkdirSync(dir, { recursive: true })

    writeFileSync(join(workspace, "daemon/package.json"), JSON.stringify({ name: "@alook/daemon", version: daemonVersion }))
    writeFileSync(join(webRoot, ".next/BUILD_ID"), "build-105\n")
    writeFileSync(join(webRoot, ".next/server/app-paths-manifest.json"), JSON.stringify({ "/(home)/page": "home.js" }))
    writeFileSync(join(webRoot, ".next/routes-manifest.json"), JSON.stringify(mainRoutes))
    writeFileSync(join(webRoot, "out/index.html"), "<html></html>")
    writeFileSync(join(webRoot, "out/c.html"), "<html></html>")
    writeFileSync(join(webRoot, "out/c/invite-shell.html"), "<html></html>")
    writeFileSync(join(webRoot, "out/sw.js"), "// sw")
    writeFileSync(join(webRoot, "out/version.json"), `${JSON.stringify(versionPayload)}\n`)
    writeFileSync(join(webRoot, "blog/src/content/post-one.mdx"), "export const metadata = {}")
    writeFileSync(join(webRoot, "blog/.next/server/app-paths-manifest.json"), JSON.stringify(blogAppPaths))
    writeFileSync(join(webRoot, "blog/.next/routes-manifest.json"), JSON.stringify(blogRoutes))
    writeFileSync(join(webRoot, "blog/.next/prerender-manifest.json"), JSON.stringify({ routes: blogPrerenderRoutes }))
    writeFileSync(join(webRoot, "blog/out/blog.html"), "<html></html>")
    writeFileSync(join(webRoot, "blog/out/404.html"), "<html></html>")
    writeFileSync(join(webRoot, "blog/out/blog/feed.xml"), "<rss />")
    writeFileSync(join(webRoot, "blog/out/BUILD_ID"), "blog-build-105\n")
    writeFileSync(join(webRoot, "blog/out/.assetsignore"), "_internal/\nBUILD_ID\n")
    writeFileSync(join(webRoot, "blog/out/_internal/blog-build-id.js"), 'export function getBlogBuildId() { return "blog-build-105" }\n')
    writeFileSync(join(webRoot, "blog/out/_internal/blog-discovery-manifest.js"), 'export function getBlogDiscoveryManifestJson() { return "{}" }\n')
    writeFileSync(join(webRoot, "blog/out/_internal/blog-og-routes.js"), 'export function getBlogIndexOgRoutes() { return { openGraphPath: "/blog/opengraph-image-a", twitterPath: "/blog/twitter-image-a" } }\n')
    writeFileSync(join(webRoot, "blog/out/og/blog/post-one"), "png")
    for (const asset of ["alook.svg", "apple-touch-icon.png", "favicon.ico", "icon-192.png", "fonts/dm-sans-600.ttf"]) {
      writeFileSync(join(webRoot, "blog/out", asset), "asset")
    }
    return webRoot
  }

  it("accepts matching version.json and rejects missing or mismatched latestDaemonVersion", () => {
    const valid = buildOutputFixture({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-105",
      latestDaemonVersion: "0.1.105",
    })
    expect(() => verifyZoneOutput(valid)).not.toThrow()

    const missing = buildOutputFixture({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId: "build-105" })
    expect(() => verifyZoneOutput(missing)).toThrow("version.json")

    const mismatched = buildOutputFixture({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-105",
      latestDaemonVersion: "0.1.104",
    })
    expect(() => verifyZoneOutput(mismatched)).toThrow("version.json")

    const withMainMap = buildOutputFixture({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-105",
      latestDaemonVersion: "0.1.105",
    })
    writeFileSync(join(withMainMap, "out/app.js.map"), "{}")
    expect(() => verifyZoneOutput(withMainMap)).toThrow("source map")

    const withBlogMap = buildOutputFixture({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "build-105",
      latestDaemonVersion: "0.1.105",
    })
    writeFileSync(join(withBlogMap, "blog/out/_next/static/app.js.map"), "{}")
    expect(() => verifyZoneOutput(withBlogMap)).toThrow("source map")
  })
})
