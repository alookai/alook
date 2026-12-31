import type { createSerwistRoute } from "@serwist/turbopack"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
const mocks = vi.hoisted(() => ({ options: null as Record<string, unknown> | null, status: 200, type: "application/javascript", script: true, shellHash: "" }))
vi.mock("@serwist/turbopack", () => ({ createSerwistRoute: (options: Record<string, unknown>) => {
  mocks.options = options
  return { GET: async () => {
    const { readdirSync } = await import("node:fs")
    const stagedFiles = readdirSync(`${options.cwd}/out/community-shell`)
    if (!stagedFiles.includes(mocks.shellHash)) throw new Error("Missing staged community shell hash")
    const body = mocks.script ? new TextEncoder().encode(`self.shell="/community-shell/${mocks.shellHash}"`).buffer : new ArrayBuffer(0)
    return {
      status: mocks.status,
      headers: new Headers({ "Content-Type": mocks.type, "Service-Worker-Allowed": "/" }),
      arrayBuffer: async () => body,
    }
  } }
} }))
import { stageCommunityShell, stageServiceWorker } from "./stage-service-worker"
type RouteOptions = Parameters<typeof createSerwistRoute>[0]
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
beforeEach(() => { mocks.status = 200; mocks.type = "application/javascript"; mocks.script = true; mocks.options = null; mocks.shellHash = createHash("sha256").update(html).digest("hex") })
const html = '<html><head><link rel="stylesheet" href="/_next/static/chunks/styles-a.css"><link rel="preload" as="font" href="/_next/static/media/font-a.woff2"><script src="/_next/static/chunks/app-a.js"></script><meta name="alook-web-build" content="fixture-build"></head><body><main data-community-shell="public">Neutral</main></body></html>'
function fixture(daemonVersion: unknown = "0.1.104") {
  const workspace = mkdtempSync(resolve(tmpdir(), "alook-public-shell-")); roots.push(workspace)
  const root = resolve(workspace, "web")
  mkdirSync(resolve(root, ".next/server/app"), { recursive: true }); mkdirSync(resolve(root, "out"))
  mkdirSync(resolve(workspace, "daemon"), { recursive: true })
  writeFileSync(resolve(workspace, "daemon/package.json"), JSON.stringify({ name: "@alook/daemon", version: daemonVersion }))
  writeFileSync(resolve(root, ".next/BUILD_ID"), "fixture-build")
  writeFileSync(resolve(root, ".next/prerender-manifest.json"), JSON.stringify({ routes: { "/c": {} } }))
  writeFileSync(resolve(root, ".next/server/app/c.html"), html)
  writeFileSync(resolve(root, "out/sw.js"), "old-worker")
  writeFileSync(resolve(root, "out/version.json"), '{"schemaVersion":1,"buildId":"old-build"}\n')
  return root
}
describe("complete build shell and worker staging", () => {
  it("builds a classic worker from explicit public asset globs", async () => {
    await stageServiceWorker(fixture())
    const options = mocks.options as RouteOptions | null
    expect(options?.swSrc).toBe("src/app/sw.ts")
    expect(options?.useNativeEsbuild).toBe(true)
    expect(options?.globPatterns).toEqual([
      ".next/static/chunks/**/*.{js,css}",
      ".next/static/media/**/*.{woff,woff2,ttf,png,jpg,jpeg,webp,svg,ico}",
      ".next/static/*/_{buildManifest,clientMiddlewareManifest,ssgManifest}.js",
      "out/community-shell/*",
      "src/app/favicon.ico",
    ])
    expect(options?.modifyURLPrefix).toEqual({ "src/app/favicon.ico": "/favicon.ico", "out/": "/" })
    expect(options?.maximumFileSizeToCacheInBytes).toBe(10 * 1024 * 1024)
    expect(options?.esbuildOptions).toEqual({ format: "iife", sourcemap: false, minify: true, define: {
      "process.env.NODE_ENV": JSON.stringify("production"), "process.env.NEXT_PUBLIC_WEB_BUILD_ID": JSON.stringify("fixture-build"),
      "self.__ALOOK_COMMUNITY_ENTRY_ASSETS": JSON.stringify([]),
      "self.__ALOOK_LOCALE_DICT_URLS": JSON.stringify({}),
    } })
  })
  it("injects allowlisted locale dict URLs into SW define without precaching them", async () => {
    const root = fixture()
    mkdirSync(resolve(root, ".cache/paraglide/dicts"), { recursive: true })
    writeFileSync(
      resolve(root, ".cache/paraglide/dicts/manifest.json"),
      JSON.stringify({
        urls: {
          "zh-CN": "/_next/static/i18n/zh-CN.0123456789ab.js",
          bad: "/api/private.js",
        },
      }),
    )
    await stageServiceWorker(root)
    const options = mocks.options as RouteOptions | null
    const define = (options?.esbuildOptions as { define?: Record<string, string> } | undefined)?.define
    expect(JSON.parse(define?.["self.__ALOOK_LOCALE_DICT_URLS"] ?? "{}")).toEqual({
      "zh-CN": "/_next/static/i18n/zh-CN.0123456789ab.js",
    })
  })
  it("retains only the current shell, core community boot assets, build manifests, and favicon while excluding non-boot and private assets", async () => {
    const root = fixture()
    mkdirSync(resolve(root, "out/_locales/zh-CN/c"), { recursive: true })
    writeFileSync(resolve(root, "out/_locales/zh-CN/c.html"), html)
    writeFileSync(resolve(root, "out/_locales/zh-CN/c/invite-shell.html"), html)
    await stageServiceWorker(root)
    const options = mocks.options as RouteOptions | null
    expect(options?.globPatterns?.some((pattern) => pattern.includes("_locales"))).toBe(false)
    const urls = [
      ".next/static/chunks/app-a.js",
      ".next/static/chunks/styles-a.css",
      ".next/static/media/font-a.woff2",
      ".next/static/PGQscKRC0WsRFC5mS4zSH/_buildManifest.js",
      ".next/static/PGQscKRC0WsRFC5mS4zSH/_clientMiddlewareManifest.js",
      ".next/static/PGQscKRC0WsRFC5mS4zSH/_ssgManifest.js",
      "/favicon.ico",
    ]
    const publicEntries = urls.map((url, i) => ({ url, revision: `public-${i}`, size: i + 1 }))
    const excluded = [
      "out/_locales/zh-CN/c.html",
      "out/_locales/zh-CN/c/invite-shell.html",
      "/_locales/zh-CN/c.html",
      ".next/static/chunks/lazy-feature.js",
      ".next/static/chunks/lazy-feature.css",
      ".next/static/media/non-boot-font.woff2",
      ".next/static/media/pdf.worker.min.35m0adryw15hm.mjs",
      "public/manifest.json",
      "public/fonts/jgs5/jgs5.ttf",
      "public/contact/gus-photo.jpeg",
      "public/alook.svg",
      "public/official-server-badge-flat.svg",
      "public/partner-server-badge-flat.svg",
      "public/apple-touch-icon.png",
      "public/icon-192.png",
      "public/icon-512.png",
      "public/sw.js", "public/unknown.png", "public/avatar.png",
      ".next/server/app/c.html", ".next/server/app/c.rsc",
      "/c", "/c?_rsc=private", "/api/community/users/me/profile",
      "/api/community/servers/server-a/avatar?v=1", "/api/files/private-a",
      "https://other.test/_next/static/chunks/app-a.js",
      ".next/static/chunks/app-a.js?account=a",
      ".next/static/media/other-worker.mjs",
      ".next/static/media/pdf.worker.min.mjs",
      ".next/static/PGQscKRC0WsRFC5mS4zSH/unknown.js",
      ".next/static/private/nested/_buildManifest.js",
    ].map((url, i) => ({ url, revision: `excluded-${i}`, size: i + 1 }))
    const shell = {
      url: `out/community-shell/${createHash("sha256").update(html).digest("hex")}`,
      revision: "shell",
      size: 1,
    }
    excluded.push({ url: `out/community-shell/${"a".repeat(64)}`, revision: "old-shell", size: 1 })
    excluded.push({ url: `${shell.url}?account=a`, revision: "query-shell", size: 1 })
    const result = await options!.manifestTransforms![0]([...publicEntries, shell, ...excluded])
    expect(result).toEqual({ manifest: [...publicEntries, shell], warnings: [] })
    expect(result.manifest[0]).toBe(publicEntries[0])
  })

  it("publishes exact prerendered bytes, verified version.json, and sw.js atomically", async () => {
    const root = fixture(); await stageServiceWorker(root)
    const hash = createHash("sha256").update(html).digest("hex")
    expect(readFileSync(resolve(root, `out/community-shell/${hash}`), "utf8")).toBe(html)
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toContain(`/community-shell/${hash}`)
    expect(JSON.parse(readFileSync(resolve(root, "out/version.json"), "utf8"))).toEqual({
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      buildId: "fixture-build",
      latestDaemonVersion: "0.1.104",
    })
    expect(mocks.options?.cwd).toBe(root)
  })
  it.each(["missing-package", "invalid-semver"])("rejects %s daemon package version before publishing version.json or sw.js", async mode => {
    const root = fixture(mode === "invalid-semver" ? "next" : "0.1.104")
    if (mode === "missing-package") rmSync(resolve(root, "../daemon/package.json"))
    await expect(stageServiceWorker(root)).rejects.toThrow()
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toBe("old-worker")
    expect(readFileSync(resolve(root, "out/version.json"), "utf8")).toBe('{"schemaVersion":1,"buildId":"old-build"}\n')
    expect(mocks.options).toBeNull()
  })
  it("updates the shell hash with bytes and removes only old generated shell assets", () => {
    const root = fixture(); const old = stageCommunityShell(root)
    writeFileSync(resolve(root, "out/community-shell/keep.txt"), "unowned")
    writeFileSync(resolve(root, ".next/server/app/c.html"), `${html}updated`)
    expect(stageCommunityShell(root)).not.toBe(old)
    expect(readdirSync(resolve(root, "out/community-shell"))).toContain("keep.txt")
    expect(readdirSync(resolve(root, "out/community-shell"))).not.toContain(old.split("/").at(-1))
  })
  it.each(["missing-document", "dynamic-document", "missing-marker"])("rejects %s instead of publishing a stale worker", async mode => {
    const root = fixture()
    if (mode === "missing-document") rmSync(resolve(root, ".next/server/app/c.html"))
    if (mode === "dynamic-document") writeFileSync(resolve(root, ".next/prerender-manifest.json"), JSON.stringify({ routes: {} }))
    if (mode === "missing-marker") writeFileSync(resolve(root, ".next/server/app/c.html"), "private document")
    await expect(stageServiceWorker(root)).rejects.toThrow()
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toBe("old-worker")
    expect(readFileSync(resolve(root, "out/version.json"), "utf8")).toBe('{"schemaVersion":1,"buildId":"old-build"}\n')
  })
  it.each(["missing", "empty", "development", "different-document"])("rejects a %s build identity before publishing a worker", async mode => {
    const root = fixture()
    if (mode === "missing") rmSync(resolve(root, ".next/BUILD_ID"))
    else writeFileSync(resolve(root, ".next/BUILD_ID"), mode === "empty" ? "" : mode === "development" ? "development" : "another-build")
    await expect(stageServiceWorker(root)).rejects.toThrow()
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toBe("old-worker")
    expect(mocks.options).toBeNull()
  })
  it.each(["status", "type", "empty-script"])("rejects bad worker %s before replacing the current script", async field => {
    const root = fixture()
    if (field === "status") mocks.status = 500
    if (field === "type") mocks.type = "text/html"
    if (field === "empty-script") mocks.script = false
    await expect(stageServiceWorker(root)).rejects.toThrow()
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toBe("old-worker")
    expect(readFileSync(resolve(root, "out/version.json"), "utf8")).toBe('{"schemaVersion":1,"buildId":"old-build"}\n')
  })
  it.each([
    ["block", "a.A(605205).then(m=>{return{Component:m.CommunityAuthenticatedEntry}})"],
    ["projection", "a.A(605205).then(a=>a.CommunityAuthenticatedEntry)"],
  ])("derives only core Wave 2 assets from the compiled %s callback", async (_, entry) => {
    const root = fixture()
    const chunksDir = resolve(root, ".next/static/chunks")
    mkdirSync(chunksDir, { recursive: true })
    writeFileSync(
      resolve(chunksDir, "app-a.js"),
      `function boot(a){
        a.A(123).then(m=>other.CommunityAuthenticatedEntry)
        a.A(123).then(m=>m.CommunityAuthenticatedEntryExtra)
        a.A(123).then(m=>m.CommunityAuthenticatedEntry())
        a.A(123).then(m=>m.CommunityAuthenticatedEntry||fallback)
        return ${entry}
      }
      const unrelated=[123,a=>{a.v(b=>Promise.all(["static/chunks/lazy-dialog.js"].map(b)).then(()=>a(888)))}];
      const mod=[605205,a=>{a.v(b=>Promise.all(["static/chunks/app-a.js","static/chunks/wave2-core-a.js","static/chunks/wave2-core-b.js","static/chunks/wave2-style.css","static/chunks/bad.html","https://other.test/static/chunks/x.js"].map(b)).then(()=>a(999)))}];`,
    )
    writeFileSync(resolve(chunksDir, "wave2-core-a.js"), "console.log('wave2-a')")
    writeFileSync(resolve(chunksDir, "wave2-core-b.js"), "console.log('wave2-b')")
    writeFileSync(resolve(chunksDir, "lazy-shiki.js"), "console.log('@shikijs')")
    writeFileSync(resolve(chunksDir, "lazy-mermaid.js"), "console.log('mermaid')")
    writeFileSync(resolve(chunksDir, "lazy-dialog.js"), "console.log('dialog')")

    await stageServiceWorker(root)
    const options = mocks.options as RouteOptions | null
    const define = (options?.esbuildOptions as { define?: Record<string, string> } | undefined)?.define
    const derived = JSON.parse(define?.["self.__ALOOK_COMMUNITY_ENTRY_ASSETS"] ?? "[]") as string[]
    expect(derived).toEqual([
      "/_next/static/chunks/wave2-core-a.js",
      "/_next/static/chunks/wave2-core-b.js",
      "/_next/static/chunks/wave2-style.css",
    ])
    expect(derived).not.toContain("/_next/static/chunks/app-a.js")
    expect(derived).not.toContain("/_next/static/chunks/lazy-shiki.js")
    expect(derived).not.toContain("/_next/static/chunks/lazy-mermaid.js")
    expect(derived).not.toContain("/_next/static/chunks/lazy-dialog.js")

    const shell = {
      url: `out/community-shell/${createHash("sha256").update(html).digest("hex")}`,
      revision: "shell",
      size: 1,
    }
    const manifestResult = await options!.manifestTransforms![0]([
      { url: ".next/static/chunks/app-a.js", revision: "w1", size: 10 },
      { url: ".next/static/chunks/wave2-core-a.js", revision: "w2", size: 10 },
      shell,
    ])
    expect(manifestResult.manifest.map(entry => entry.url)).toEqual([
      ".next/static/chunks/app-a.js",
      shell.url,
    ])
  })
  it("fails closed when compiled Wave 1 chunks exist on disk but the Wave 2 entry loader is missing", async () => {
    const root = fixture()
    const chunksDir = resolve(root, ".next/static/chunks")
    mkdirSync(chunksDir, { recursive: true })
    writeFileSync(resolve(chunksDir, "app-a.js"), "console.log('wave1 without entry loader')")
    await expect(stageServiceWorker(root)).rejects.toThrow("Compiled community authenticated entry Wave 2 asset list is missing or empty")
    expect(readFileSync(resolve(root, "out/sw.js"), "utf8")).toBe("old-worker")
  })
  it("fails closed when any .map source map exists in public out/", async () => {
    const root = fixture()
    writeFileSync(resolve(root, "out/leaked.js.map"), "{}")
    await expect(stageServiceWorker(root)).rejects.toThrow("source maps")
  })
})
