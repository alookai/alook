import { resolveCommunityModulePlan } from "../community/navigation/community-route"
import { isCommunityApplicationPath } from "../community/navigation/application-route"

export const BUSINESS_UPDATE_MARKER = "__alook_schema_update"
export const WORKER_VERSION_PROBE = "alook:worker-version"
export const CURRENT_DOCUMENT_REQUEST = "alook:current-document"
export const WARM_COMMUNITY_ENTRY_ASSETS = "alook:warm-community-entry-assets"

export type LiveWebVersion = { schemaVersion: number; buildId: string; latestDaemonVersion?: string }
export type BusinessDocumentIdentity = { schemaVersion: number; buildId?: string }
export type VersionProbeFailure = { reason: string; httpStatus?: number }

let lastVersionProbeFailure: VersionProbeFailure | null = null

export function getLastVersionProbeFailure(): VersionProbeFailure | null {
  return lastVersionProbeFailure
}

export function resetLastVersionProbeFailureForTests(): void {
  lastVersionProbeFailure = null
}

const WEB_BUILD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const RELEASE_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const CHUNK_LOAD_ERROR_PATTERN =
  /\bChunkLoadError\b|Loading (?:CSS )?chunk\b|Failed to load chunk\b|Failed to fetch dynamically imported module\b|Importing a module script failed\b|error loading dynamically imported module\b|Unable to preload CSS\b/i
const CHUNK_ASSET_PATH_PATTERN = /^\/_next\/static\/(?:chunks|css)\//

function parseReleaseTuple(value: unknown): readonly [number, number, number] | null {
  const match = typeof value === "string" ? RELEASE_VERSION_PATTERN.exec(value) : null
  if (!match) return null
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])]
  return tuple.every(Number.isSafeInteger) ? tuple : null
}

export const isValidReleaseVersion = (value: unknown): value is string => parseReleaseTuple(value) !== null

export function pickHigherReleaseVersion(a: string | undefined, b: string | undefined): string | undefined {
  const parsedA = parseReleaseTuple(a), parsedB = parseReleaseTuple(b)
  if (!parsedA) return parsedB ? b : undefined
  if (!parsedB) return a
  return (parsedA[0] - parsedB[0] || parsedA[1] - parsedB[1] || parsedA[2] - parsedB[2]) >= 0 ? a : b
}

export function isValidWebBuildId(value: unknown): value is string {
  return typeof value === "string" && WEB_BUILD_ID_PATTERN.test(value)
}

export function isChunkLoadError(error: unknown, depth = 0): boolean {
  if (depth > 3 || !error || typeof error !== "object") return false
  const record = error as { name?: unknown; message?: unknown; cause?: unknown }
  if (record.name === "ChunkLoadError") return true
  if (typeof record.message === "string" && CHUNK_LOAD_ERROR_PATTERN.test(record.message)) return true
  if (record.cause !== undefined && record.cause !== error) return isChunkLoadError(record.cause, depth + 1)
  return false
}

export function isChunkResourceErrorEvent(event: Event): boolean {
  const target = event.target as { tagName?: unknown; src?: unknown; href?: unknown } | null | undefined
  if (!target || typeof target.tagName !== "string") return false
  const tag = target.tagName.toUpperCase()
  const rawUrl = tag === "SCRIPT" ? target.src : tag === "LINK" ? target.href : undefined
  if (typeof rawUrl !== "string" || !rawUrl) return false
  try {
    const base = typeof window !== "undefined" ? window.location.href : "https://alook.invalid"
    const url = new URL(rawUrl, base)
    if (typeof window !== "undefined" && url.origin !== new URL(base).origin) return false
    return CHUNK_ASSET_PATH_PATTERN.test(url.pathname)
  } catch {
    return false
  }
}

export function isBusinessDocumentPath(pathname: string): boolean {
  return isCommunityApplicationPath(pathname) || resolveCommunityModulePlan(pathname).route === "public-invite"
}

export function isCurrentBusinessDocument(): boolean {
  try { return typeof window !== "undefined" && isBusinessDocumentPath(new URL(window.location.href).pathname) } catch { return false }
}

export function businessUpdateMarker(version: number, buildId?: string): string {
  return buildId ? `${version}:${buildId}` : String(version)
}

export function parseBusinessUpdateMarker(raw: string | null): { marker: string; attempt: number } | null {
  if (!raw) return null
  const sep = raw.indexOf("~")
  const marker = sep === -1 ? raw : raw.slice(0, sep)
  const colon = marker.indexOf(":")
  const versionPart = colon === -1 ? marker : marker.slice(0, colon)
  if (!/^[1-9]\d*$/.test(versionPart) || !Number.isSafeInteger(Number.parseInt(versionPart, 10))) return null
  if (colon !== -1 && !isValidWebBuildId(marker.slice(colon + 1))) return null
  if (sep === -1) return { marker, attempt: 1 }
  const suffix = raw.slice(sep + 1)
  if (!/^[1-9]\d*$/.test(suffix)) return null
  const parsed = Number.parseInt(suffix, 10)
  return Number.isSafeInteger(parsed) ? { marker, attempt: parsed } : null
}

export function businessUpdateUrl(href: string, version: number, buildId?: string, attempt?: number): string | null {
  const url = new URL(href)
  if (!isBusinessDocumentPath(url.pathname)) return null
  const base = businessUpdateMarker(version, buildId)
  const current = url.searchParams.get(BUSINESS_UPDATE_MARKER)
  if (attempt === undefined) {
    if (current === base) return null
    url.searchParams.set(BUSINESS_UPDATE_MARKER, base)
    return url.href
  }
  let suffix = attempt > 1 ? attempt : 0
  let param = suffix > 0 ? `${base}~${suffix}` : base
  while (param === current) {
    suffix = suffix > 0 ? suffix + 1 : 2
    param = `${base}~${suffix}`
  }
  url.searchParams.set(BUSINESS_UPDATE_MARKER, param)
  return url.href
}

export async function navigateLegacyBusinessWindow(
  client: { url: string; navigate(url: string): Promise<unknown> },
  origin: string,
  schemaVersion: number,
  buildId: string,
  explicitRetry = false,
): Promise<boolean> {
  try {
    const url = new URL(client.url)
    if (url.origin !== origin || !isBusinessDocumentPath(url.pathname)) return false
    if (explicitRetry) url.searchParams.delete(BUSINESS_UPDATE_MARKER)
    const next = businessUpdateUrl(url.href, schemaVersion, buildId)
    return next ? Boolean(await Promise.resolve(client.navigate(next))) : false
  } catch {
    return false
  }
}

type WorkerPostMessageTarget = { postMessage(message: unknown, transfer: Transferable[]): void }

export function probeBusinessIdentity(target: WorkerPostMessageTarget, type: string, timeout = 1500): Promise<BusinessDocumentIdentity | null> {
  return new Promise(resolve => {
    const channel = new MessageChannel()
    const finish = (identity: BusinessDocumentIdentity | null) => {
      clearTimeout(timer)
      channel.port1.close()
      channel.port2.close()
      resolve(identity)
    }
    const timer = setTimeout(() => finish(null), timeout)
    channel.port1.onmessage = event => {
      const data = event.data
      finish(Number.isSafeInteger(data?.schemaVersion) && data.schemaVersion > 0 ? {
        schemaVersion: data.schemaVersion,
        ...(isValidWebBuildId(data.buildId) ? { buildId: data.buildId } : {}),
      } : null)
    }
    try { target.postMessage({ type }, [channel.port2]) } catch { finish(null) }
  })
}

export async function fetchLiveVersion(
  origin: string,
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<LiveWebVersion | null> {
  if (typeof fetch !== "function") {
    lastVersionProbeFailure = { reason: "no_fetch" }
    return null
  }
  if (signal?.aborted) {
    lastVersionProbeFailure = { reason: "aborted" }
    return null
  }
  let targetUrl: string
  try { targetUrl = new URL("/version.json", origin).href } catch {
    lastVersionProbeFailure = { reason: "invalid_url" }
    return null
  }
  const controller = typeof AbortController === "function" ? new AbortController() : null
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let aborted = false
  let onAbort = () => controller?.abort()
  const cancelPromise = new Promise<never>((_, reject) => {
    onAbort = () => {
      aborted = true
      controller?.abort()
      reject(new Error("Version check aborted"))
    }
    timer = setTimeout(() => {
      timedOut = true
      controller?.abort()
      reject(new Error("Version check timed out"))
    }, timeoutMs)
  })
  signal?.addEventListener("abort", onAbort, { once: true })
  try {
    const response = await Promise.race([
      fetch(targetUrl, {
        cache: "no-store",
        redirect: "error",
        mode: "same-origin",
        credentials: "omit",
        ...(controller ? { signal: controller.signal } : {}),
      }),
      cancelPromise,
    ])
    if (response.redirected) {
      lastVersionProbeFailure = { reason: "redirected", httpStatus: response.status }
      return null
    }
    if (!response.ok || response.status !== 200) {
      lastVersionProbeFailure = { reason: "http_error", httpStatus: response.status }
      return null
    }
    const mediaType = (response.headers?.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase()
    if (mediaType !== "application/json") {
      lastVersionProbeFailure = { reason: "non_json", httpStatus: response.status }
      return null
    }
    const data: unknown = await Promise.race([response.json(), cancelPromise])
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      lastVersionProbeFailure = { reason: "invalid_payload", httpStatus: response.status }
      return null
    }
    const { schemaVersion, buildId, latestDaemonVersion } = data as { schemaVersion?: unknown; buildId?: unknown; latestDaemonVersion?: unknown }
    if (!Number.isSafeInteger(schemaVersion) || Number(schemaVersion) <= 0 || !isValidWebBuildId(buildId)) {
      lastVersionProbeFailure = { reason: "invalid_payload", httpStatus: response.status }
      return null
    }
    lastVersionProbeFailure = null
    return { schemaVersion: Number(schemaVersion), buildId, ...(isValidReleaseVersion(latestDaemonVersion) ? { latestDaemonVersion } : {}) }
  } catch {
    lastVersionProbeFailure = { reason: timedOut ? "timeout" : aborted ? "aborted" : "network" }
    return null
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}
