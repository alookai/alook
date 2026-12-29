import { existsSync, readFileSync } from "node:fs"
import { basename, join } from "node:path"
import { runInNewContext } from "node:vm"
import { gzipSync } from "node:zlib"

export type ForbiddenAssetHit = { chunk: string; marker: string }

export function readHtmlAttr(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}="([^"]+)"`, "i").exec(tag)
  return match ? match[1] : null
}

export function formatKiB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KiB`
}

export function extractNextHtmlAssets(
  html: string,
  assetPrefix = "",
): { scriptUrls: string[]; styleUrls: string[] } {
  const staticPrefix = `${assetPrefix}/_next/static/`
  const escaped = staticPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const scriptUrls = [...new Set(
    [...html.matchAll(new RegExp(`<script\\b[^>]*\\bsrc="(${escaped}[^"]+\\.js)"[^>]*>`, "gi"))]
      .map((m) => m[1]),
  )]
  const styleUrls = [...new Set(
    [...html.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*>/gi)]
      .map((m) => readHtmlAttr(m[0], "href"))
      .filter((href): href is string => Boolean(href && href.startsWith(staticPrefix))),
  )]
  return { scriptUrls, styleUrls }
}

export function measureNextStaticAssets(
  nextDir: string,
  urls: readonly string[],
  forbiddenSubstrings: readonly string[] = [],
  label = "Budget",
  assetPrefix = "",
): {
  rawBytes: number
  gzipBytes: number
  maxSingleName: string | null
  maxSingleRawBytes: number
  forbiddenHits: ForbiddenAssetHit[]
} {
  let rawBytes = 0
  let gzipBytes = 0
  let maxSingleName: string | null = null
  let maxSingleRawBytes = 0
  const forbiddenHits: ForbiddenAssetHit[] = []
  const nextUrlPrefix = `${assetPrefix}/_next/`

  for (const url of urls) {
    const rel = url.startsWith(nextUrlPrefix) ? url.slice(nextUrlPrefix.length) : url.replace(/^\/_next\//, "")
    const assetPath = join(nextDir, rel)
    if (!existsSync(assetPath)) {
      throw new Error(`${label} budget check failed: referenced static asset missing on disk: ${assetPath}`)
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

export function extractClientReferenceManifestAssets(
  nextDir: string,
  sourcePath: string,
  text: string,
  label = "Budget",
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
    throw new Error(`${label} budget check failed: client-reference manifest yielded 0 JS chunks: ${sourcePath}`)
  }
  return { scriptUrls: [...scriptUrls], styleUrls: [...styleUrls] }
}
