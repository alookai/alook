import {
  KNOWN_RUNTIME_IDS,
  RUNTIME_LATEST_VERSION_SOURCES,
  type KnownRuntimeId,
  type RuntimeLatestVersionSource,
  type RuntimeLatestVersionsResponse,
} from "../contracts/runtime-update-contract";
import {
  createKvSwrStore,
  fetchUpstreamJsonPayload,
  type KvSwrCache,
  type UpstreamJsonFailureReason,
} from "../lib/kv-swr";

export const RUNTIME_LATEST_VERSIONS_KV_KEY = "community:runtimes:latest-versions:v1";
export const RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS = 20 * 60 * 1000;
export const RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS = 24 * 60 * 60;
export const RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS = 3_500;
const PARTIAL_TTL_MS = 60 * 1000;

export type RuntimeVersionKvCache = KvSwrCache;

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

class UpstreamFetchError extends Error {
  constructor(
    readonly reason: UpstreamJsonFailureReason,
    readonly status: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(reason);
  }
}

const swrStore = createKvSwrStore<StoredEntry>(RUNTIME_LATEST_VERSIONS_KV_KEY);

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
  const outcome = await fetchUpstreamJsonPayload(url, fetchFn, timeoutMs, () => nowMs);
  if (!outcome.ok) {
    throw new UpstreamFetchError(outcome.reason, outcome.status, outcome.retryAfterMs);
  }
  return outcome.data;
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

export async function getRuntimeLatestVersions(
  opts: GetRuntimeLatestVersionsOptions = {},
): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (opts.now ?? Date.now)();
  const freshTtlMs = opts.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const kvTtlSeconds = opts.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS;
  const timeoutMs = opts.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? fetch;
  const state = opts.kv ? swrStore.getState(opts.kv) : null;

  const cached = await swrStore.readCached(opts.kv, state, parseEntry);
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
      reason: UpstreamJsonFailureReason;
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
        await swrStore.persist(opts.kv, state, backoffEntry, kvTtlSeconds);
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
        await swrStore.persist(opts.kv, state, nextEntry, kvTtlSeconds);
      } else if (maxNpmBackoffMs > 0) {
        const coldBackoffEntry: StoredEntry = {
          versions,
          fetchedAt,
          expiresAt: nextNpmBackoffUntil,
          npmBackoffUntil: nextNpmBackoffUntil,
        };
        await swrStore.persist(opts.kv, state, coldBackoffEntry, kvTtlSeconds);
      }
    }
    return { versions, fetchedAt };
  };

  if (cached && opts.waitUntil && state) {
    swrStore.scheduleRefresh(state, nowMs, opts.waitUntil, refresh);
    return { versions: cached.versions, fetchedAt: cached.fetchedAt };
  }
  return refresh();
}
