import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { scanWorkerEdgeCacheOrigins } from "./worker-edge-cache-origin-contract"

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)))

function writeFixture(root: string, relPath: string, content: string): void {
  const absPath = join(root, relPath)
  mkdirSync(dirname(absPath), { recursive: true })
  writeFileSync(absPath, content, "utf8")
}

function withTempWorkspace(run: (root: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "alook-edge-cache-origin-contract-"))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("Worker caches.default origin-isolation AST contract", () => {
  it("enforces dynamic origin isolation across every Worker caches.default site with zero false positives", () => {
    const result = scanWorkerEdgeCacheOrigins(REPO_ROOT)
    expect(result.scannedCount).toBeGreaterThan(200)
    expect(result.matchedFiles).toEqual([
      "src/api/src/routes/public-spotlights.ts",
      "src/api/src/routes/public-theme-packs.ts",
      "src/page-host/src/live-routes.mjs",
      "src/page-host/src/static-host.mjs",
      "src/release-host/src/index.ts",
      "src/shared/src/community/doc-storage.ts",
      "src/web/blog/custom-worker.ts",
      "src/web/src/lib/badge-edge.ts",
      "src/web/src/lib/media-edge.ts",
    ])
    expect(result.violations).toEqual([])
  })

  it("catches hardcoded origins, const-aliased origins, helper-wrapped literals, and bare relative paths", () => {
    withTempWorkspace((root) => {
      writeFixture(
        root,
        "src/api/src/routes/bad-hardcoded.ts",
        [
          "export async function run(id: string) {",
          "  const cache = (globalThis as { caches?: { default?: Cache } }).caches?.default",
          "  await cache?.match(new Request(`https://alook.ai/api/public/${id}`))",
          "  await cache?.put(new Request('https://staging.alook.ai/api/public/x'), new Response('ok'))",
          "  await cache?.delete('https://release-host.internal/channel-pair/stable')",
          "}",
        ].join("\n"),
      )

      writeFixture(
        root,
        "src/release-host/src/bad-const-and-helper.ts",
        [
          "const ORIGIN = 'https://alook.internal'",
          "const makeKey = (name: string) => new Request(`${ORIGIN}/item/${name}`)",
          "const makeWrapped = (base: string, id: string) => new Request(`${base}/v1/${id}`)",
          "export async function run(id: string) {",
          "  const edgeCache = (globalThis as { caches?: { default?: Cache } }).caches?.default",
          "  await edgeCache?.match(makeKey(id))",
          "  await edgeCache?.put(makeWrapped('https://alook.ai', id), new Response('ok'))",
          "}",
        ].join("\n"),
      )

      writeFixture(
        root,
        "src/web/src/lib/bad-relative.ts",
        [
          "export async function run(id: string) {",
          "  const cache = caches.default",
          "  await cache.match('/__cache/static')",
          "  await cache.put(new Request(`/__cache/${id}`), new Response('ok'))",
          "}",
        ].join("\n"),
      )

      const result = scanWorkerEdgeCacheOrigins(root)
      expect(result.violations.map((v) => [v.file, v.reason])).toEqual([
        ["src/api/src/routes/bad-hardcoded.ts", "hardcoded_origin"],
        ["src/api/src/routes/bad-hardcoded.ts", "hardcoded_origin"],
        ["src/api/src/routes/bad-hardcoded.ts", "hardcoded_origin"],
        ["src/release-host/src/bad-const-and-helper.ts", "hardcoded_origin"],
        ["src/release-host/src/bad-const-and-helper.ts", "hardcoded_origin"],
        ["src/web/src/lib/bad-relative.ts", "bare_relative_path"],
        ["src/web/src/lib/bad-relative.ts", "bare_relative_path"],
      ])
    })
  })

  it("allows dynamic request/env origins and ignores non-cache alook.ai headers or fetch fallbacks", () => {
    withTempWorkspace((root) => {
      writeFixture(
        root,
        "src/web/blog/custom-worker.ts",
        [
          "function buildKey(url: URL, buildId: string) {",
          "  const normalized = new URL(url.toString())",
          "  normalized.searchParams.set('__build', buildId)",
          "  return new Request(normalized.toString(), { method: 'GET' })",
          "}",
          "export async function handle(request: Request, slug: string) {",
          "  const cache = (caches as unknown as { default?: Cache }).default",
          "  const url = new URL(request.url)",
          "  const hit = await cache?.match(buildKey(url, 'b1'))",
          "  if (hit) return hit",
          "  const headers = new Headers()",
          "  headers.set('Link', `<https://alook.ai/blog/${slug}>; rel=\"canonical\"`)",
          "  const upstream = await fetch('https://alook.ai/health')",
          "  return new Response(upstream.body, { headers })",
          "}",
        ].join("\n"),
      )

      writeFixture(
        root,
        "src/page-host/src/static-host.mjs",
        [
          "const tracked = new Map()",
          "export async function run(request, env, key) {",
          "  const webOrigin = env.WEB_ORIGIN || 'https://alook.ai'",
          "  tracked.delete('https://alook.ai/unrelated')",
          "  const cache = typeof caches !== 'undefined' ? caches.default : null",
          "  const origin = new URL(request.url).origin",
          "  const cacheKey = `${origin}/__edge/${key}`",
          "  if (cache) await cache.match(cacheKey)",
          "  return fetch(`${webOrigin}/api/ping`)",
          "}",
        ].join("\n"),
      )

      const result = scanWorkerEdgeCacheOrigins(root)
      expect(result.matchedFiles).toEqual([
        "src/page-host/src/static-host.mjs",
        "src/web/blog/custom-worker.ts",
      ])
      expect(result.violations).toEqual([])
    })
  })
})
