import {
  createKvSwrStore,
  fetchUpstreamJsonPayload,
  parseReleaseVersion,
  type KvSwrCache,
  type UpstreamJsonFailureReason,
} from "@alook/shared"

export const DAEMON_LATEST_VERSION_KV_KEY = "public:daemon:latest-version:v1"
export const DAEMON_LATEST_VERSION_FRESH_TTL_MS = 5 * 60 * 1000
export const DAEMON_LATEST_VERSION_KV_TTL_SECONDS = 24 * 60 * 60
export const DAEMON_RELEASE_MANIFEST_URL = "https://releases.alook.ai/daemon/manifest.json"
export const DAEMON_NPM_LATEST_URL = "https://registry.npmjs.org/@alook/daemon/latest"

const DAEMON_LATEST_VERSION_FETCH_TIMEOUT_MS = 4_000
const DAEMON_PACKAGE_NAME = "@alook/daemon"

export interface ApiDaemonVersionResult {
  readonly version: string
  readonly package: string
}

export type ApiDaemonVersionKvCache = KvSwrCache

export interface ApiFetchLatestDaemonVersionOptions {
  readonly kv?: ApiDaemonVersionKvCache
  readonly fetchFn?: typeof fetch
  readonly now?: () => number
  readonly timeoutMs?: number
  readonly freshTtlMs?: number
  readonly kvTtlSeconds?: number
  readonly waitUntil?: (promise: Promise<unknown>) => void
}

type DaemonVersionSource = "release-manifest" | "npm"
type DaemonUpstreamLogSource = "release_manifest" | "npm"

interface StoredDaemonVersionEntry {
  version: string
  fetchedAt: string
  expiresAt: number
  source: DaemonVersionSource
  npmBackoffUntil?: number
}

const swrStore = createKvSwrStore<StoredDaemonVersionEntry>(DAEMON_LATEST_VERSION_KV_KEY)

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseStoredEntry(raw: string | null): StoredDaemonVersionEntry | null {
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainRecord(parsed)) return null
    if (
      typeof parsed.version !== "string"
      || parseReleaseVersion(parsed.version) === null
      || typeof parsed.fetchedAt !== "string"
      || typeof parsed.expiresAt !== "number"
      || !Number.isFinite(parsed.expiresAt)
      || (parsed.source !== "release-manifest" && parsed.source !== "npm")
    ) {
      return null
    }
    const npmBackoffUntil = typeof parsed.npmBackoffUntil === "number"
      && Number.isFinite(parsed.npmBackoffUntil) && parsed.npmBackoffUntil > 0
      ? parsed.npmBackoffUntil
      : undefined
    return {
      version: parsed.version,
      fetchedAt: parsed.fetchedAt,
      expiresAt: parsed.expiresAt,
      source: parsed.source,
      ...(npmBackoffUntil !== undefined ? { npmBackoffUntil } : {}),
    }
  } catch {
    return null
  }
}

function logUpstreamFailure(
  source: DaemonUpstreamLogSource,
  status: number | null,
  reason: UpstreamJsonFailureReason,
  elapsedMs: number,
  retryAfterMs: number | null = null,
): void {
  console.warn("daemon_latest_version_upstream_failed", {
    source,
    status,
    reason,
    elapsedMs: Math.max(0, elapsedMs),
    ...(retryAfterMs !== null ? { retryAfterSec: Math.ceil(retryAfterMs / 1000) } : {}),
  })
}

async function fetchUpstreamJson(
  source: DaemonUpstreamLogSource,
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  now: () => number,
) {
  const outcome = await fetchUpstreamJsonPayload(url, fetchFn, timeoutMs, now)
  if (!outcome.ok) {
    logUpstreamFailure(source, outcome.status, outcome.reason, outcome.elapsedMs, outcome.retryAfterMs)
  }
  return outcome
}

function extractManifestVersion(data: unknown): string | null {
  if (!isPlainRecord(data)) return null
  if (data.schemaVersion !== 1 || data.channel !== "stable") return null
  if (!isPlainRecord(data.daemon) || typeof data.daemon.version !== "string") return null
  return parseReleaseVersion(data.daemon.version) !== null ? data.daemon.version : null
}

function extractNpmVersion(data: unknown): string | null {
  if (!isPlainRecord(data) || typeof data.version !== "string") return null
  return parseReleaseVersion(data.version) !== null ? data.version : null
}

function toResult(version: string): ApiDaemonVersionResult {
  return { version, package: DAEMON_PACKAGE_NAME }
}

export async function fetchLatestDaemonVersion(
  opts: ApiFetchLatestDaemonVersionOptions = {},
): Promise<ApiDaemonVersionResult | null> {
  const now = opts.now ?? Date.now
  const nowMs = now()
  const freshTtlMs = opts.freshTtlMs ?? DAEMON_LATEST_VERSION_FRESH_TTL_MS
  const kvTtlSeconds = opts.kvTtlSeconds ?? DAEMON_LATEST_VERSION_KV_TTL_SECONDS
  const timeoutMs = opts.timeoutMs ?? DAEMON_LATEST_VERSION_FETCH_TIMEOUT_MS
  const fetchFn = opts.fetchFn ?? fetch
  const state = opts.kv ? swrStore.getState(opts.kv) : null

  const cached = await swrStore.readCached(opts.kv, state, parseStoredEntry)
  if (cached && nowMs < cached.expiresAt) {
    return toResult(cached.version)
  }

  const refresh = async (): Promise<ApiDaemonVersionResult | null> => {
    const activeNpmBackoffUntil = Math.max(cached?.npmBackoffUntil ?? 0, state?.npmBackoffUntilMs ?? 0)
    const manifestOutcome = await fetchUpstreamJson(
      "release_manifest", DAEMON_RELEASE_MANIFEST_URL, fetchFn, timeoutMs, now,
    )
    if (manifestOutcome.ok) {
      const manifestVersion = extractManifestVersion(manifestOutcome.data)
      if (manifestVersion) {
        if (opts.kv && state) {
          await swrStore.persist(opts.kv, state, {
            version: manifestVersion,
            fetchedAt: new Date(nowMs).toISOString(),
            expiresAt: nowMs + freshTtlMs,
            source: "release-manifest",
            ...(activeNpmBackoffUntil > nowMs ? { npmBackoffUntil: activeNpmBackoffUntil } : {}),
          }, kvTtlSeconds)
        }
        return toResult(manifestVersion)
      }
      logUpstreamFailure("release_manifest", 200, "invalid_payload", manifestOutcome.elapsedMs)
    }

    if (nowMs >= activeNpmBackoffUntil) {
      const npmOutcome = await fetchUpstreamJson("npm", DAEMON_NPM_LATEST_URL, fetchFn, timeoutMs, now)
      if (npmOutcome.ok) {
        const npmVersion = extractNpmVersion(npmOutcome.data)
        if (npmVersion) {
          if (opts.kv && state) {
            await swrStore.persist(opts.kv, state, {
              version: npmVersion,
              fetchedAt: new Date(nowMs).toISOString(),
              expiresAt: nowMs + freshTtlMs,
              source: "npm",
            }, kvTtlSeconds)
          }
          return toResult(npmVersion)
        }
        logUpstreamFailure("npm", 200, "invalid_payload", npmOutcome.elapsedMs)
      } else if (npmOutcome.retryAfterMs !== null) {
        const nextNpmBackoffUntil = Math.max(activeNpmBackoffUntil, nowMs + npmOutcome.retryAfterMs)
        if (state) state.npmBackoffUntilMs = Math.max(state.npmBackoffUntilMs, nextNpmBackoffUntil)
        if (cached && opts.kv && state) {
          await swrStore.persist(opts.kv, state, { ...cached, npmBackoffUntil: nextNpmBackoffUntil }, kvTtlSeconds)
        }
      }
    }

    return cached ? toResult(cached.version) : null
  }

  if (cached && opts.waitUntil && state) {
    swrStore.scheduleRefresh(state, nowMs, opts.waitUntil, refresh)
    return toResult(cached.version)
  }

  return refresh()
}
