import { parseReleaseVersion } from "@alook/shared"

export const DAEMON_LATEST_VERSION_KV_KEY = "public:daemon:latest-version:v1"
export const DAEMON_LATEST_VERSION_FRESH_TTL_MS = 5 * 60 * 1000
export const DAEMON_LATEST_VERSION_KV_TTL_SECONDS = 24 * 60 * 60
export const DAEMON_RELEASE_MANIFEST_URL = "https://releases.alook.ai/daemon/manifest.json"
export const DAEMON_NPM_LATEST_URL = "https://registry.npmjs.org/@alook/daemon/latest"

const DAEMON_LATEST_VERSION_FETCH_TIMEOUT_MS = 4_000

const DAEMON_PACKAGE_NAME = "@alook/daemon"
const UPSTREAM_USER_AGENT = "Alook-API/1.0 (+https://alook.ai)"
const SWR_COOLDOWN_MS = 60 * 1000
const RATE_LIMIT_MIN_BACKOFF_MS = 60 * 1000
const RATE_LIMIT_DEFAULT_BACKOFF_MS = 5 * 60 * 1000
const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60 * 1000
const MAX_RETRY_AFTER_HEADER_LEN = 64
const RETRY_AFTER_SECONDS_RE = /^\d{1,10}$/

export interface ApiDaemonVersionResult {
  readonly version: string
  readonly package: string
}

export interface ApiDaemonVersionKvCache {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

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
type DaemonUpstreamFailureReason =
  | "http_error"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "invalid_payload"

interface StoredDaemonVersionEntry {
  version: string
  fetchedAt: string
  expiresAt: number
  source: DaemonVersionSource
  npmBackoffUntil?: number
}

interface DaemonVersionSwrState {
  inflight: Promise<unknown> | null
  entry: StoredDaemonVersionEntry | null
  cooldownUntilMs: number
  npmBackoffUntilMs: number
}

const swrStateByKv = new WeakMap<ApiDaemonVersionKvCache, DaemonVersionSwrState>()

function getSwrState(kv: ApiDaemonVersionKvCache): DaemonVersionSwrState {
  let state = swrStateByKv.get(kv)
  if (!state) {
    state = {
      inflight: null,
      entry: null,
      cooldownUntilMs: 0,
      npmBackoffUntilMs: 0,
    }
    swrStateByKv.set(kv, state)
  }
  return state
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function clampBackoffMs(ms: number): number {
  if (!Number.isFinite(ms)) return RATE_LIMIT_DEFAULT_BACKOFF_MS
  return Math.min(RATE_LIMIT_MAX_BACKOFF_MS, Math.max(RATE_LIMIT_MIN_BACKOFF_MS, ms))
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_RETRY_AFTER_HEADER_LEN) return null
  if (RETRY_AFTER_SECONDS_RE.test(trimmed)) return clampBackoffMs(Number(trimmed) * 1000)
  const parsedAt = Date.parse(trimmed)
  return Number.isFinite(parsedAt) ? clampBackoffMs(parsedAt - nowMs) : null
}

function resolveRateLimitBackoffMs(status: number, retryAfterHeader: string | null, nowMs: number): number | null {
  const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, nowMs)
  if (status === 429) return parsedRetryAfter ?? RATE_LIMIT_DEFAULT_BACKOFF_MS
  return status === 503 ? parsedRetryAfter : null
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
  reason: DaemonUpstreamFailureReason,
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

type UpstreamJsonOutcome =
  | { readonly ok: true; readonly data: unknown; readonly elapsedMs: number }
  | { readonly ok: false; readonly retryAfterMs: number | null }

async function fetchUpstreamJson(
  source: DaemonUpstreamLogSource,
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  now: () => number,
): Promise<UpstreamJsonOutcome> {
  const startedAt = now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res: Response
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": UPSTREAM_USER_AGENT },
      signal: controller.signal,
    })
  } catch (err) {
    clearTimeout(timer)
    const isTimeout = controller.signal.aborted
      || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))
    logUpstreamFailure(source, null, isTimeout ? "timeout" : "network_error", now() - startedAt)
    return { ok: false, retryAfterMs: null }
  }
  try {
    if (!res.ok) {
      const retryAfterMs = resolveRateLimitBackoffMs(res.status, res.headers?.get?.("retry-after") ?? null, now())
      await res.body?.cancel().catch(() => undefined)
      const reason = retryAfterMs !== null ? "rate_limited" : "http_error"
      logUpstreamFailure(source, res.status, reason, now() - startedAt, retryAfterMs)
      return { ok: false, retryAfterMs }
    }
    try {
      return { ok: true, data: (await res.json()) as unknown, elapsedMs: now() - startedAt }
    } catch {
      logUpstreamFailure(source, res.status, "invalid_payload", now() - startedAt)
      return { ok: false, retryAfterMs: null }
    }
  } finally {
    clearTimeout(timer)
  }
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

async function persistEntry(
  kv: ApiDaemonVersionKvCache,
  state: DaemonVersionSwrState,
  entry: StoredDaemonVersionEntry,
  kvTtlSeconds: number,
): Promise<void> {
  state.entry = entry
  try {
    await kv.put(DAEMON_LATEST_VERSION_KV_KEY, JSON.stringify(entry), { expirationTtl: kvTtlSeconds })
  } catch {
    // Cache write errors never fail the read response.
  }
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
  const state = opts.kv ? getSwrState(opts.kv) : null

  let cached: StoredDaemonVersionEntry | null = null
  if (opts.kv) {
    try {
      cached = parseStoredEntry(await opts.kv.get(DAEMON_LATEST_VERSION_KV_KEY))
    } catch {
      cached = null
    }
  }
  if (cached && state?.entry && state.entry.expiresAt > cached.expiresAt) {
    cached = state.entry
  }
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
          await persistEntry(opts.kv, state, {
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
            await persistEntry(opts.kv, state, {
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
          await persistEntry(opts.kv, state, { ...cached, npmBackoffUntil: nextNpmBackoffUntil }, kvTtlSeconds)
        }
      }
    }

    return cached ? toResult(cached.version) : null
  }

  if (cached && opts.waitUntil && state) {
    if (!state.inflight && nowMs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = nowMs + SWR_COOLDOWN_MS
      state.inflight = refresh()
        .catch(() => undefined)
        .finally(() => {
          state.inflight = null
        })
      opts.waitUntil(state.inflight)
    }
    return toResult(cached.version)
  }

  return refresh()
}
