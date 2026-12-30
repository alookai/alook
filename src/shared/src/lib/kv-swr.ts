export const UPSTREAM_JSON_USER_AGENT = "Alook-API/1.0 (+https://alook.ai)";
export const KV_SWR_COOLDOWN_MS = 60 * 1000;
const RATE_LIMIT_MIN_BACKOFF_MS = 60 * 1000;
const RATE_LIMIT_DEFAULT_BACKOFF_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60 * 1000;
const MAX_RETRY_AFTER_HEADER_LEN = 64;
const RETRY_AFTER_SECONDS_RE = /^\d{1,10}$/;

export interface KvSwrCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

export interface KvSwrState<TEntry extends { expiresAt: number }> {
  inflight: Promise<unknown> | null;
  entry: TEntry | null;
  cooldownUntilMs: number;
  npmBackoffUntilMs: number;
}

export type UpstreamJsonFailureReason =
  | "http_error"
  | "rate_limited"
  | "timeout"
  | "network_error"
  | "invalid_payload";

export type UpstreamJsonFetchResult =
  | { readonly ok: true; readonly data: unknown; readonly elapsedMs: number }
  | {
      readonly ok: false;
      readonly reason: UpstreamJsonFailureReason;
      readonly status: number | null;
      readonly retryAfterMs: number | null;
      readonly elapsedMs: number;
    };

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

export function resolveRateLimitBackoffMs(
  status: number,
  retryAfterHeader: string | null,
  nowMs: number,
): number | null {
  const parsedRetryAfter = parseRetryAfterMs(retryAfterHeader, nowMs);
  if (status === 429) return parsedRetryAfter ?? RATE_LIMIT_DEFAULT_BACKOFF_MS;
  return status === 503 ? parsedRetryAfter : null;
}

export async function fetchUpstreamJsonPayload(
  url: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  now: () => number,
): Promise<UpstreamJsonFetchResult> {
  const startedAt = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json", "User-Agent": UPSTREAM_JSON_USER_AGENT },
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const isTimeout = controller.signal.aborted
      || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    return {
      ok: false,
      reason: isTimeout ? "timeout" : "network_error",
      status: null,
      retryAfterMs: null,
      elapsedMs: now() - startedAt,
    };
  }
  try {
    if (!res.ok) {
      const retryAfterMs = resolveRateLimitBackoffMs(
        res.status,
        res.headers?.get?.("retry-after") ?? null,
        now(),
      );
      await res.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        reason: retryAfterMs !== null ? "rate_limited" : "http_error",
        status: res.status,
        retryAfterMs,
        elapsedMs: now() - startedAt,
      };
    }
    try {
      return { ok: true, data: (await res.json()) as unknown, elapsedMs: now() - startedAt };
    } catch {
      return {
        ok: false,
        reason: "invalid_payload",
        status: res.status,
        retryAfterMs: null,
        elapsedMs: now() - startedAt,
      };
    }
  } finally {
    clearTimeout(timer);
  }
}

export function createKvSwrStore<TEntry extends { expiresAt: number }>(kvKey: string) {
  const stateByKv = new WeakMap<KvSwrCache, KvSwrState<TEntry>>();

  function getState(kv: KvSwrCache): KvSwrState<TEntry> {
    let state = stateByKv.get(kv);
    if (!state) {
      state = {
        inflight: null,
        entry: null,
        cooldownUntilMs: 0,
        npmBackoffUntilMs: 0,
      };
      stateByKv.set(kv, state);
    }
    return state;
  }

  async function readCached(
    kv: KvSwrCache | undefined,
    state: KvSwrState<TEntry> | null,
    parse: (raw: string | null) => TEntry | null,
  ): Promise<TEntry | null> {
    let cached: TEntry | null = null;
    if (kv) {
      try {
        cached = parse(await kv.get(kvKey));
      } catch {
        cached = null;
      }
    }
    if (cached && state?.entry && state.entry.expiresAt > cached.expiresAt) {
      return state.entry;
    }
    return cached;
  }

  async function persist(
    kv: KvSwrCache,
    state: KvSwrState<TEntry>,
    entry: TEntry,
    kvTtlSeconds: number,
  ): Promise<void> {
    state.entry = entry;
    try {
      await kv.put(kvKey, JSON.stringify(entry), { expirationTtl: kvTtlSeconds });
    } catch {
      // Cache write errors never fail the read response.
    }
  }

  function scheduleRefresh(
    state: KvSwrState<TEntry>,
    nowMs: number,
    waitUntil: (promise: Promise<unknown>) => void,
    refresh: () => Promise<unknown>,
  ): void {
    if (!state.inflight && nowMs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = nowMs + KV_SWR_COOLDOWN_MS;
      state.inflight = refresh()
        .catch(() => undefined)
        .finally(() => {
          state.inflight = null;
        });
      waitUntil(state.inflight);
    }
  }

  return { getState, readCached, persist, scheduleRefresh };
}
