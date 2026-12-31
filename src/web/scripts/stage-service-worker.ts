import { createSerwistRoute } from "@serwist/turbopack"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { isValidReleaseVersion } from "../src/lib/service-worker/business-upgrade"
import { isMainAppPublicAssetPath, isNextBuildManifestPath } from "../src/lib/service-worker/public-cache"
import { communityShellDirectory, communityShellHash } from "../src/lib/service-worker/community-shell"
import { extractCommunityAuthenticatedEntryAssets } from "./community-entry-assets"

export function communityShellBootAssets(html: string): Set<string> {
  const assets = new Set<string>()
  for (const match of html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[^"]+)"[^>]*>/gi)) {
    if (isMainAppPublicAssetPath(match[1])) assets.add(match[1])
  }
  for (const match of html.matchAll(/<link\b[^>]*\bhref="(\/_next\/static\/[^"]+)"[^>]*>/gi)) {
    if (isMainAppPublicAssetPath(match[1])) assets.add(match[1])
  }
  return assets
}

export function stageCommunityShell(webRoot: string): string {
  const buildId = readFileSync(resolve(webRoot, ".next/BUILD_ID"), "utf8").trim()
  if (!buildId || buildId === "development" || !/^[a-zA-Z0-9_-]+$/.test(buildId)) throw new Error("Completed Web build identity is missing")
  const prerender = JSON.parse(readFileSync(resolve(webRoot, ".next/prerender-manifest.json"), "utf8")) as { routes: Record<string, unknown> }
  if (!Object.hasOwn(prerender.routes, "/c")) throw new Error("Community shell must be prerendered without request data")
  const html = readFileSync(resolve(webRoot, ".next/server/app/c.html"))
  if (!html.includes('data-community-shell="public"')) throw new Error("Generated community shell marker is missing")
  if (!html.includes(`<meta name="alook-web-build" content="${buildId}"`)) throw new Error("Compiled document does not match the completed Web build identity")
  const hash = createHash("sha256").update(html).digest("hex")
  const filename = hash
  const directory = resolve(webRoot, `out${communityShellDirectory}`)
  mkdirSync(directory, { recursive: true })
  for (const old of readdirSync(directory)) {
    if (communityShellHash(`${communityShellDirectory}${old}`)) rmSync(resolve(directory, old))
  }
  writeFileSync(resolve(directory, filename), html)
  return `${communityShellDirectory}${filename}`
}

function readDaemonPackageVersion(webRoot: string): string {
  const pkg = JSON.parse(readFileSync(resolve(webRoot, "../daemon/package.json"), "utf8")) as { version?: unknown }
  if (!isValidReleaseVersion(pkg.version)) throw new Error("Daemon package version is missing or invalid")
  return pkg.version
}

export function assertNoPublicSourceMaps(rootDir: string): void {
  if (!existsSync(rootDir)) return
  const found: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".map")) found.push(relative(rootDir, full))
    }
  }
  walk(rootDir)
  if (found.length > 0) {
    throw new Error(`Public static export must not contain source maps: ${found.join(", ")}`)
  }
}

function readLocaleDictUrls(webRoot: string): Record<string, string> {
  const manifestPath = resolve(webRoot, ".cache/paraglide/dicts/manifest.json")
  if (!existsSync(manifestPath)) return {}
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { urls?: Record<string, unknown> }
  if (!parsed?.urls || typeof parsed.urls !== "object") return {}
  const valid: Record<string, string> = {}
  for (const [locale, url] of Object.entries(parsed.urls)) {
    if (typeof url === "string" && isMainAppPublicAssetPath(url)) {
      valid[locale] = url
    }
  }
  return valid
}

export async function stageServiceWorker(webRoot: string): Promise<void> {
  assertNoPublicSourceMaps(resolve(webRoot, "out"))
  const latestDaemonVersion = readDaemonPackageVersion(webRoot)
  const shellUrl = stageCommunityShell(webRoot)
  const buildId = readFileSync(resolve(webRoot, ".next/BUILD_ID"), "utf8").trim()
  const localeDictUrls = readLocaleDictUrls(webRoot)
  const bootAssets = communityShellBootAssets(readFileSync(resolve(webRoot, ".next/server/app/c.html"), "utf8"))
  const entryAssetsResult = extractCommunityAuthenticatedEntryAssets(resolve(webRoot, ".next"), bootAssets)
  if (entryAssetsResult.scannedWave1JsFiles > 0 && entryAssetsResult.assets.length === 0) {
    throw new Error("Compiled community authenticated entry Wave 2 asset list is missing or empty")
  }
  const communityEntryAssets = entryAssetsResult.assets
  const serviceWorker = createSerwistRoute({
    cwd: webRoot,
    swSrc: "src/app/sw.ts",
    useNativeEsbuild: true,
    globPatterns: [
      ".next/static/chunks/**/*.{js,css}",
      ".next/static/media/**/*.{woff,woff2,ttf,png,jpg,jpeg,webp,svg,ico}",
      ".next/static/*/_{buildManifest,clientMiddlewareManifest,ssgManifest}.js",
      "out/community-shell/*",
      "src/app/favicon.ico",
    ],
    modifyURLPrefix: { "src/app/favicon.ico": "/favicon.ico", "out/": "/" },
    maximumFileSizeToCacheInBytes: 10 * 1024 * 1024,
    manifestTransforms: [async entries => ({
      manifest: entries.filter(entry => {
        const pathname = entry.url.replace(/^\.next\//, "/_next/").replace(/^out\//, "/")
        return pathname === shellUrl
          || pathname === "/favicon.ico"
          || isNextBuildManifestPath(pathname)
          || bootAssets.has(pathname)
      }),
      warnings: [],
    })],
    esbuildOptions: { format: "iife", sourcemap: false, minify: true, define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "process.env.NEXT_PUBLIC_WEB_BUILD_ID": JSON.stringify(buildId),
      "self.__ALOOK_COMMUNITY_ENTRY_ASSETS": JSON.stringify(communityEntryAssets),
      "self.__ALOOK_LOCALE_DICT_URLS": JSON.stringify(localeDictUrls),
    } },
  })
  const response = await serviceWorker.GET(new Request("https://build.invalid/sw.js"), { params: Promise.resolve({ path: "sw.js" }) })
  if (response.status !== 200 || response.headers.get("Content-Type") !== "application/javascript"
    || response.headers.get("Service-Worker-Allowed") !== "/") throw new Error("Generated public service worker metadata is invalid")
  const bytes = Buffer.from(await response.arrayBuffer())
  if (!bytes.length || !bytes.includes(shellUrl)) throw new Error("Generated service worker is missing the current community shell")
  const versionPayload = `${JSON.stringify({ schemaVersion: BUSINESS_SCHEMA_VERSION, buildId, latestDaemonVersion })}\n`
  const versionPath = resolve(webRoot, "out/version.json")
  const versionTmp = `${versionPath}.${process.pid}.tmp`
  writeFileSync(versionTmp, versionPayload, "utf8")
  renameSync(versionTmp, versionPath)
  const stagedVersion = JSON.parse(readFileSync(versionPath, "utf8")) as { schemaVersion?: unknown; buildId?: unknown; latestDaemonVersion?: unknown }
  if (stagedVersion.schemaVersion !== BUSINESS_SCHEMA_VERSION || stagedVersion.buildId !== buildId || stagedVersion.latestDaemonVersion !== latestDaemonVersion) {
    throw new Error("Generated version.json metadata does not match the completed Web build")
  }
  writeFileSync(resolve(webRoot, "out/sw.js"), bytes)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void stageServiceWorker(fileURLToPath(new URL("../", import.meta.url))).catch(error => { console.error(error); process.exitCode = 1 })
}
