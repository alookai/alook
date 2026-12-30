import {
  KNOWN_RUNTIME_IDS,
  RUNTIME_LATEST_VERSION_SOURCES,
  type KnownRuntimeId,
  type RuntimeLatestVersionSource,
  type RuntimeLatestVersionsResponse,
} from "../contracts/runtime-update-contract";

export const RUNTIME_LATEST_VERSIONS_KV_KEY = "community:runtimes:latest-versions:v1";
export const RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS = 20 * 60 * 1000;
export const RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS = 24 * 60 * 60;
export const RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS = 3_500;
const PARTIAL_TTL_MS = 60 * 1000;
const SWR_COOLDOWN_MS = 60 * 1000;
const UPSTREAM_USER_AGENT = "Alook-API/1.0 (+https://alook.ai)";
const RATE_LIMIT_MIN_BACKOFF_MS = 60 * 1000;
const RATE_LIMIT_DEFAULT_BACKOFF_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60 * 1000;
const MAX_RETRY_AFTER_HEADER_LEN = 64;
const RETRY_AFTER_SECONDS_RE = /^\d{1,10}$/;

export interface RuntimeVersionKvCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface GetRuntimeLatestVersionsOptions {
  readonly kv?: RuntimeVersionKvCache;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly freshTtlMs?: number;
  readonly kvTtlSeconds?: number;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

interface StoredEntry {
  versions: Record<string, string | null>;
  fetchedAt: string;
  expiresAt: number;
  npmBackoffUntil?: number;
}

type UpstreamFailureReason =
  | "http_error"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "invalid_payload";

class UpstreamFetchError extends Error {
  constructor(
    readonly reason: UpstreamFailureReason,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(reason);
  }
}

function clampBackoffMs(ms: number): number {
  if (!Number.isFinite(ms)) return RATE_LIMIT_DEFAULT_BACKOFF_MS;
  return Math.min(RATE_LIMIT_MAX_BACKOFF_MS, Math.max(RATE_LIMIT_MIN_BACKOFF_MS, ms));
}

function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_RETRY_AFTER_HEADER_LEN) return null;
  if (RETRY_AFTER_SECONDS_RE.test(trimmed)) return clampBackoffMs(Number(trimmed) * 1000);
  const parsedAt = Date.parse(trimmed);
  return Number.isFinite(parsedAt) ? clampBackoffMs(parsedAt - nowMs) : null;
}

function resolveRateLimitBackoffMs(status: number, retryAfterHeader: string | null, nowMs: number): number | null {
  const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (status === 429) return parsedRetryAfter ?? RATE_LIMIT_DEFAULT_BACKOFF_MS;
  return status === 503 ? parsedRetryAfter : null;
}

function isValidVer(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && /\d+\.\d+/.test(value);
}

function parseEntry(raw: string | null): StoredEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredEntry>;
    if (
      !parsed
      || typeof parsed.fetchedAt !== "string"
      || typeof parsed.expiresAt !== "number"
      || !Number.isFinite(parsed.expiresAt)
      || !parsed.versions
      || typeof parsed.versions !== "object"
      || Array.isArray(parsed.versions)
    ) {
      return null;
    }
    const versions: Record<string, string | null> = {};
    for (const id of KNOWN_RUNTIME_IDS) {
      const value = (parsed.versions as Record<string, unknown>)[id];
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind !== "none" && isValidVer(value) ? value : null;
    }
    const npmBackoffUntil = typeof parsed.npmBackoffUntil === "number"
      && Number.isFinite(parsed.npmBackoffUntil) && parsed.npmBackoffUntil > 0
      ? parsed.npmBackoffUntil
      : undefined;
    return {
      versions,
      fetchedAt: parsed.fetchedAt,
      expiresAt: parsed.expiresAt,
      ...(npmBackoffUntil !== undefined ? { npmBackoffUntil } : {}),
    };
  } catch {
    return null;
  }
}

async function fetchJsonPayload(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  nowMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": UPSTREAM_USER_AGENT },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = controller.signal.aborted
      || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    throw new UpstreamFetchError(isTimeout ? "timeout" : "network_error");
  }
  try {
    if (!res.ok) {
      const retryAfterMs = resolveRateLimitBackoffMs(res.status, res.headers?.get?.("retry-after") ?? null, nowMs);
      await res.body?.cancel().catch(() => undefined);
      throw new UpstreamFetchError(retryAfterMs !== null ? "rate_limited" : "http_error", res.status, retryAfterMs);
    }
    try {
      return await res.json();
    } catch {
      throw new UpstreamFetchError("invalid_payload", res.status);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function fetchSourceLatest(
  source: Exclude<RuntimeLatestVersionSource, { readonly kind: "none" }>,
  loadJson: (url: string) => Promise<unknown>,
): Promise<string> {
  if (source.kind === "npm") {
    const pkg = source.packageName;
    const pkgPath = pkg.startsWith("@") && pkg.includes("/")
      ? `@${pkg.slice(1).split("/").map(encodeURIComponent).join("/")}`
      : encodeURIComponent(pkg);
    const data = (await loadJson(`https://registry.npmjs.org/${pkgPath}/latest`)) as { version?: unknown };
    if (!isValidVer(data?.version)) throw new UpstreamFetchError("invalid_payload", 200);
    return data.version;
  }
  if (source.kind === "json-version") {
    const data = (await loadJson(source.url)) as { version?: unknown };
    if (!isValidVer(data?.version)) throw new UpstreamFetchError("invalid_payload", 200);
    return data.version;
  }
  const data = (await loadJson(source.url)) as { agents?: unknown };
  const agent = Array.isArray(data?.agents)
    ? (data.agents as Array<{ id?: unknown; version?: unknown }>).find((entry) => entry?.id === source.agentId)
    : undefined;
  if (!isValidVer(agent?.version)) throw new UpstreamFetchError("invalid_payload", 200);
  return agent.version;
}

interface SwrCacheState {
  inflight: Promise<unknown> | null;
  entry: StoredEntry | null;
  cooldownUntilMs: number;
  npmBackoffUntilMs: number;
}

const swrStateByKv = new WeakMap<RuntimeVersionKvCache, SwrCacheState>();

function getSwrState(kv: RuntimeVersionKvCache): SwrCacheState {
  let state = swrStateByKv.get(kv);
  if (!state) {
    state = {
      inflight: null,
      entry: null,
      cooldownUntilMs: 0,
      npmBackoffUntilMs: 0,
    };
    swrStateByKv.set(kv, state);
  }
  return state;
}

async function persistEntry(
  kv: RuntimeVersionKvCache,
  state: SwrCacheState,
  entry: StoredEntry,
  kvTtlSeconds: number,
): Promise<void> {
  state.entry = entry;
  try {
    await kv.put(RUNTIME_LATEST_VERSIONS_KV_KEY, JSON.stringify(entry), { expirationTtl: kvTtlSeconds });
  } catch {
    // Cache write errors never fail the read response.
  }
}

export async function getRuntimeLatestVersions(
  opts: GetRuntimeLatestVersionsOptions = {},
): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (opts.now ?? Date.now)();
  const freshTtlMs = opts.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const kvTtlSeconds = opts.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS;
  const timeoutMs = opts.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? fetch;
  const state = opts.kv ? getSwrState(opts.kv) : null;

  let cached: StoredEntry | null = null;
  if (opts.kv) {
    try {
      cached = parseEntry(await opts.kv.get(RUNTIME_LATEST_VERSIONS_KV_KEY));
    } catch {
      cached = null;
    }
  }
  if (cached && state?.entry && state.entry.expiresAt > cached.expiresAt) {
    cached = state.entry;
  }
  if (cached && nowMs < cached.expiresAt) {
    return { versions: cached.versions, fetchedAt: cached.fetchedAt };
  }

  const refresh = async (): Promise<RuntimeLatestVersionsResponse> => {
    const activeNpmBackoffUntil = Math.max(
      cached?.npmBackoffUntil ?? 0,
      state?.npmBackoffUntilMs ?? 0,
    );
    const isNpmBackedOff = nowMs < activeNpmBackoffUntil;
    const targets = KNOWN_RUNTIME_IDS.flatMap((id) => {
      const source = RUNTIME_LATEST_VERSION_SOURCES[id];
      return source.kind !== "none" ? [{ id, source }] : [];
    });
    const skippedNpmIds = new Set<KnownRuntimeId>();
    const activeTargets = targets.filter(({ id, source }) => {
      if (isNpmBackedOff && source.kind === "npm") {
        skippedNpmIds.add(id);
        return false;
      }
      return true;
    });

    const inflightByUrl = new Map<string, Promise<unknown>>();
    const loadJson = (url: string): Promise<unknown> => {
      let pending = inflightByUrl.get(url);
      if (!pending) {
        pending = fetchJsonPayload(url, fetchFn, timeoutMs, nowMs);
        inflightByUrl.set(url, pending);
      }
      return pending;
    };
    const settled = await Promise.allSettled(
      activeTargets.map(async ({ id, source }) => ({
        id,
        version: await fetchSourceLatest(source, loadJson),
      })),
    );

    const fresh = new Map<KnownRuntimeId, string>();
    const rateLimitedIds = new Set<KnownRuntimeId>();
    const failures: Array<{
      runtimeId: KnownRuntimeId;
      sourceKind: RuntimeLatestVersionSource["kind"];
      status: number | null;
      reason: UpstreamFailureReason;
    }> = [];
    let maxNpmBackoffMs = 0;
    let maxRetryAfterMs = 0;

    settled.forEach((outcome, index) => {
      const { id, source } = activeTargets[index]!;
      if (outcome.status === "fulfilled") {
        fresh.set(outcome.value.id, outcome.value.version);
        return;
      }
      const err = outcome.reason instanceof UpstreamFetchError
        ? outcome.reason
        : new UpstreamFetchError("network_error");
      failures.push({ runtimeId: id, sourceKind: source.kind, status: err.status, reason: err.reason });
      if (err.retryAfterMs !== null) {
        rateLimitedIds.add(id);
        maxRetryAfterMs = Math.max(maxRetryAfterMs, err.retryAfterMs);
        if (source.kind === "npm") maxNpmBackoffMs = Math.max(maxNpmBackoffMs, err.retryAfterMs);
      }
    });

    if (failures.length > 0) {
      console.warn("runtime_latest_versions_upstream_failed", {
        failedCount: failures.length,
        rateLimitedCount: rateLimitedIds.size,
        ...(maxRetryAfterMs > 0 ? { maxRetryAfterSec: Math.ceil(maxRetryAfterMs / 1000) } : {}),
        failures,
      });
    }

    const nextNpmBackoffUntil = maxNpmBackoffMs > 0
      ? Math.max(activeNpmBackoffUntil, nowMs + maxNpmBackoffMs)
      : (isNpmBackedOff ? activeNpmBackoffUntil : 0);
    if (state && nextNpmBackoffUntil > state.npmBackoffUntilMs) {
      state.npmBackoffUntilMs = nextNpmBackoffUntil;
    }

    if (fresh.size === 0 && cached) {
      if (maxNpmBackoffMs > 0 && opts.kv && state) {
        state.cooldownUntilMs = Math.max(state.cooldownUntilMs, nextNpmBackoffUntil);
        const backoffEntry: StoredEntry = {
          versions: cached.versions,
          fetchedAt: cached.fetchedAt,
          expiresAt: Math.max(cached.expiresAt, nextNpmBackoffUntil),
          npmBackoffUntil: nextNpmBackoffUntil,
        };
        await persistEntry(opts.kv, state, backoffEntry, kvTtlSeconds);
      }
      return { versions: cached.versions, fetchedAt: cached.fetchedAt };
    }

    const fetchedAt = new Date(nowMs).toISOString();
    const versions: Record<string, string | null> = {};
    for (const id of KNOWN_RUNTIME_IDS) {
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind !== "none"
        ? (fresh.get(id) ?? cached?.versions[id] ?? null)
        : null;
    }

    if (opts.kv && state) {
      const hasNpmBackoff = nextNpmBackoffUntil > nowMs;
      if (fresh.size > 0) {
        const missingIds = targets.filter(({ id }) => versions[id] === null).map(({ id }) => id);
        const hasNonBackoffMissing = missingIds.some(
          (id) => !(hasNpmBackoff && (skippedNpmIds.has(id) || rateLimitedIds.has(id))),
        );
        const ttlMs = missingIds.length === 0
          ? freshTtlMs
          : hasNonBackoffMissing
            ? Math.min(freshTtlMs, PARTIAL_TTL_MS)
            : Math.min(freshTtlMs, Math.max(PARTIAL_TTL_MS, nextNpmBackoffUntil - nowMs));
        const nextEntry: StoredEntry = {
          versions,
          fetchedAt,
          expiresAt: nowMs + ttlMs,
          ...(hasNpmBackoff ? { npmBackoffUntil: nextNpmBackoffUntil } : {}),
        };
        await persistEntry(opts.kv, state, nextEntry, kvTtlSeconds);
      } else if (maxNpmBackoffMs > 0) {
        const coldBackoffEntry: StoredEntry = {
          versions,
          fetchedAt,
          expiresAt: nextNpmBackoffUntil,
          npmBackoffUntil: nextNpmBackoffUntil,
        };
        await persistEntry(opts.kv, state, coldBackoffEntry, kvTtlSeconds);
      }
    }
    return { versions, fetchedAt };
  };

  if (cached && opts.waitUntil && state) {
    if (!state.inflight && nowMs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = nowMs + SWR_COOLDOWN_MS;
      state.inflight = refresh()
        .catch(() => undefined)
        .finally(() => {
          state.inflight = null;
        });
      opts.waitUntil(state.inflight);
    }
    return { versions: cached.versions, fetchedAt: cached.fetchedAt };
  }
  return refresh();
}
