import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { isMainAppPublicAssetPath } from "../src/lib/service-worker/public-cache"

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export type CommunityEntryAssetsResult = {
  scannedWave1JsFiles: number
  loaderModuleId: string | null
  assets: string[]
}

export function extractCommunityAuthenticatedEntryAssets(
  nextDir: string,
  wave1Assets: Iterable<string>,
): CommunityEntryAssetsResult {
  const wave1Set = new Set<string>()
  const wave1JsContents: string[] = []

  for (const url of wave1Assets) {
    wave1Set.add(url)
    if (!url.endsWith(".js")) continue
    const rel = url.replace(/^\/_next\//, "")
    const fullPath = join(nextDir, rel)
    if (!existsSync(fullPath)) continue
    wave1JsContents.push(readFileSync(fullPath, "utf8"))
  }

  let loaderModuleId: string | null = null
  for (const text of wave1JsContents) {
    const match = /\.A\((\d+|"[^"]+"|'[^']+')\)\.then\((?:[^)]*=>\s*\{[^}]*CommunityAuthenticatedEntry|\s*([A-Za-z_$][\w$]*)\s*=>\s*\2\.CommunityAuthenticatedEntry\s*\))/.exec(text)
    if (match?.[1]) {
      loaderModuleId = match[1]
      break
    }
  }

  if (!loaderModuleId) {
    return {
      scannedWave1JsFiles: wave1JsContents.length,
      loaderModuleId: null,
      assets: [],
    }
  }

  const escapedId = escapeRegExp(loaderModuleId)
  const loaderPattern = new RegExp(
    `(?:^|[,;({\\[])${escapedId},\\s*\\w+\\s*=>\\s*\\{\\s*\\w+\\.v\\(\\s*\\w+\\s*=>\\s*Promise\\.all\\(\\[([^\\]]+)\\]`,
  )

  let rawEntries: string[] | null = null
  for (const text of wave1JsContents) {
    const match = loaderPattern.exec(text)
    if (match?.[1]) {
      const parsed = JSON.parse(`[${match[1]}]`) as unknown
      if (Array.isArray(parsed) && parsed.every((item): item is string => typeof item === "string")) {
        rawEntries = parsed
        break
      }
    }
  }

  if (!rawEntries) {
    return {
      scannedWave1JsFiles: wave1JsContents.length,
      loaderModuleId,
      assets: [],
    }
  }

  const derived = new Set<string>()
  for (const entry of rawEntries) {
    const pathname = entry.startsWith("/_next/") ? entry : `/_next/${entry.replace(/^\/+/, "")}`
    if (!isMainAppPublicAssetPath(pathname)) continue
    if (wave1Set.has(pathname)) continue
    derived.add(pathname)
  }

  return {
    scannedWave1JsFiles: wave1JsContents.length,
    loaderModuleId,
    assets: [...derived].sort(),
  }
}
