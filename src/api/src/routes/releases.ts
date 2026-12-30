import { Hono } from "hono"
import { verifyGitHubOidcToken } from "../services/github-oidc"
import { fetchLatestDaemonVersion } from "../services/npm"
import { checkRateLimit } from "../services/rate-limit"
import { isProductionMode, resolveRateLimitIpKey } from "../services/request-security"
import { tryGetExecutionCtx } from "./route-helpers"
import { compareVersions, parseStableSemver } from "@alook/shared"
import {
  RELEASE_CACHE_SECONDS as API_RELEASE_CACHE_SECONDS,
  RELEASE_MANIFEST_KV_KEY as API_RELEASE_MANIFEST_KV_KEY,
  RELEASE_MANIFEST_MAX_BYTES as API_RELEASE_MANIFEST_MAX_BYTES,
  isDesktopUpdaterPlatformKey,
  readReleaseManifestFromKv,
  validateReleaseManifest,
} from "@alook/shared/release-manifest"
import type { AppEnv } from "../types"

const NO_STORE_HEADERS = { "Cache-Control": "no-store" }
const DAEMON_LATEST_VERSION_CACHE_HEADERS = {
  "Cache-Control": "public, max-age=60, stale-while-revalidate=300",
}

function unavailableResponse(): Response {
  return Response.json(
    { error: "Release manifest unavailable" },
    { status: 503, headers: NO_STORE_HEADERS },
  )
}

function syncJsonError(error: string, status: number): Response {
  return Response.json({ error }, { status, headers: NO_STORE_HEADERS })
}

function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")
  if (!header) return null
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match ? match[1]! : null
}

async function readBoundedBodyText(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; status: 400 | 413; error: string }> {
  const declaredLength = request.headers.get("content-length")
  if (declaredLength !== null && /^\d+$/.test(declaredLength.trim())) {
    const contentLength = Number(declaredLength.trim())
    if (contentLength > maxBytes) {
      return { ok: false, status: 413, error: "Release manifest exceeds maximum size" }
    }
  }

  if (!request.body) {
    return { ok: false, status: 400, error: "Missing request body" }
  }

  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        try {
          await reader.cancel()
        } catch {
          // Ignore stream cancellation error after exceeding size limit.
        }
        return { ok: false, status: 413, error: "Release manifest exceeds maximum size" }
      }
      chunks.push(value)
    }
  } catch {
    return { ok: false, status: 400, error: "Failed to read request body" }
  }

  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  try {
    return { ok: true, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(merged) }
  } catch {
    return { ok: false, status: 400, error: "Request body must be valid UTF-8" }
  }
}

export const daemonLatestVersionRoutes = new Hono<AppEnv>()
  .get("/latest-version", async (c) => {
    const execCtx = tryGetExecutionCtx(c)
    const waitUntil = execCtx ? (p: Promise<unknown>) => execCtx.waitUntil(p) : undefined
    const result = await fetchLatestDaemonVersion({ kv: c.env.CACHE_KV, waitUntil })
    if (!result) {
      return Response.json(
        { error: "failed to fetch latest daemon version" },
        { status: 502, headers: NO_STORE_HEADERS },
      )
    }
    return Response.json(result, { headers: DAEMON_LATEST_VERSION_CACHE_HEADERS })
  })

export const desktopUpdateRoutes = new Hono<AppEnv>()
  .get("/update/:target/:arch/:current_version", async (c) => {
    const target = c.req.param("target")
    const arch = c.req.param("arch")
    const currentVersionRaw = c.req.param("current_version")
    const bundleType = new URL(c.req.url).searchParams.get("bundle_type")
    const platformKey = `${target}-${arch}-${bundleType}`
    const currentVersion = parseStableSemver(currentVersionRaw)
    if (!isDesktopUpdaterPlatformKey(platformKey) || !currentVersion) {
      return new Response(null, { status: 204 })
    }

    const kv = c.env.CACHE_KV
    if (!kv) {
      console.warn("desktop_updater_unavailable", { stage: "binding" })
      return unavailableResponse()
    }

    const result = await readReleaseManifestFromKv(kv)
    if (result.status !== "ok") {
      if (result.status === "corrupt") {
        console.warn("desktop_updater_unavailable", { stage: "manifest", reason: result.reason })
      } else if (result.status === "error") {
        console.warn("desktop_updater_unavailable", { stage: "kv", error_kind: result.errorKind })
      }
      return unavailableResponse()
    }

    const { desktopUpdater } = result.manifest
    if (!desktopUpdater) {
      return unavailableResponse()
    }

    const latestVersion = parseStableSemver(desktopUpdater.version)
    if (!latestVersion || compareVersions(latestVersion, currentVersion) <= 0) {
      return new Response(null, { status: 204 })
    }

    const platformEntry = desktopUpdater.platforms[platformKey]
    if (!platformEntry) {
      return new Response(null, { status: 204 })
    }

    return Response.json(
      {
        version: desktopUpdater.version,
        notes: desktopUpdater.notes,
        pub_date: desktopUpdater.pub_date,
        platforms: {
          [platformKey]: {
            url: platformEntry.url,
            signature: platformEntry.signature,
          },
        },
      },
      {
        headers: { "Cache-Control": `public, max-age=${API_RELEASE_CACHE_SECONDS}` },
      },
    )
  })

export const releasesSyncRoutes = new Hono<AppEnv>()
  .get("/catalog", async (c) => {
    const kv = c.env.CACHE_KV
    if (!kv) {
      console.warn("download_catalog_unavailable", { stage: "binding" })
      return Response.json(
        { installers: [], unavailable: true },
        { status: 503, headers: NO_STORE_HEADERS },
      )
    }

    const result = await readReleaseManifestFromKv(kv)
    if (result.status === "ok") {
      return Response.json(
        { installers: result.manifest.installers, unavailable: false },
        {
          status: 200,
          headers: { "Cache-Control": `public, max-age=${API_RELEASE_CACHE_SECONDS}` },
        },
      )
    }

    if (result.status === "corrupt") {
      console.warn("download_catalog_unavailable", { stage: "manifest", reason: result.reason })
    } else if (result.status === "error") {
      console.warn("download_catalog_unavailable", { stage: "kv", error_kind: result.errorKind })
    }

    return Response.json(
      { installers: [], unavailable: true },
      { status: 503, headers: NO_STORE_HEADERS },
    )
  })
  .post("/sync", async (c) => {
    const token = extractBearerToken(c.req.raw)
    if (!token) {
      return syncJsonError("Missing or invalid Authorization header", 401)
    }

    const ipKey = await resolveRateLimitIpKey(c.req.raw, isProductionMode(c.env))
    const rate = await checkRateLimit(c.env, "releases:syncIp", ipKey)
    if (!rate.allowed) {
      return Response.json(
        { error: "Too many requests" },
        { status: 429, headers: { ...NO_STORE_HEADERS, "Retry-After": String(rate.retryAfterSec) } },
      )
    }

    const auth = await verifyGitHubOidcToken(token)
    if (!auth.ok) {
      return syncJsonError(auth.error, auth.status)
    }

    const bodyResult = await readBoundedBodyText(c.req.raw, API_RELEASE_MANIFEST_MAX_BYTES)
    if (!bodyResult.ok) {
      return syncJsonError(bodyResult.error, bodyResult.status)
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyResult.text)
    } catch {
      return syncJsonError("Invalid JSON payload", 400)
    }

    const validation = validateReleaseManifest(parsed)
    if (!validation.ok) {
      return syncJsonError(validation.error, 400)
    }

    const serialized = JSON.stringify(validation.manifest)
    if (new TextEncoder().encode(serialized).byteLength > API_RELEASE_MANIFEST_MAX_BYTES) {
      return syncJsonError("Release manifest exceeds maximum size", 413)
    }

    const kv = c.env.CACHE_KV
    if (!kv) {
      return syncJsonError("Release manifest storage unavailable", 503)
    }

    try {
      await kv.put(API_RELEASE_MANIFEST_KV_KEY, serialized)
    } catch {
      return syncJsonError("Failed to persist release manifest", 503)
    }

    const { manifest } = validation
    return Response.json(
      {
        ok: true,
        syncedAt: manifest.syncedAt,
        installerCount: manifest.installers.length,
        desktopVersion: manifest.desktopUpdater?.version ?? null,
        desktopPlatformCount: manifest.desktopUpdater
          ? Object.keys(manifest.desktopUpdater.platforms).length
          : 0,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    )
  })
