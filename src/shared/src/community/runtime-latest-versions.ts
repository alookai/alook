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
    return { versions, fetchedAt: parsed.fetchedAt, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

async function fetchJsonPayload(url: string, fetchFn: typeof fetch, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`upstream returned ${res.status}`);
    }
    return await res.json();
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
    if (!isValidVer(data?.version)) throw new Error("invalid npm latest version payload");
    return data.version;
  }
  if (source.kind === "json-version") {
    const data = (await loadJson(source.url)) as { version?: unknown };
    if (!isValidVer(data?.version)) throw new Error("invalid json-version payload");
    return data.version;
  }
  const data = (await loadJson(source.url)) as { agents?: unknown };
  const agent = Array.isArray(data?.agents)
    ? (data.agents as Array<{ id?: unknown; version?: unknown }>).find((entry) => entry?.id === source.agentId)
    : undefined;
  if (!isValidVer(agent?.version)) throw new Error("invalid acp-registry payload");
  return agent.version;
}

const SWR_COOLDOWN_MS = 60 * 1000;

interface SwrCacheState {
  inflight: Promise<void> | null;
  entry: StoredEntry | null;
  cooldownUntilMs: number;
}

const swrStateByKv = new WeakMap<RuntimeVersionKvCache, SwrCacheState>();

function getSwrState(kv: RuntimeVersionKvCache): SwrCacheState {
  let state = swrStateByKv.get(kv);
  if (!state) {
    state = {
      inflight: null,
      entry: null,
      cooldownUntilMs: 0,
    };
    swrStateByKv.set(kv, state);
  }
  return state;
}

export async function getRuntimeLatestVersions(
  opts: GetRuntimeLatestVersionsOptions = {},
): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (opts.now ?? Date.now)();
  const freshTtlMs = opts.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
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
    return {
      versions: cached.versions,
      fetchedAt: cached.fetchedAt,
    };
  }

  const refresh = async (): Promise<RuntimeLatestVersionsResponse> => {
    const targets = KNOWN_RUNTIME_IDS.flatMap((id) => {
      const source = RUNTIME_LATEST_VERSION_SOURCES[id];
      return source.kind !== "none" ? [{ id, source }] : [];
    });
    const inflightByUrl = new Map<string, Promise<unknown>>();
    const loadJson = (url: string): Promise<unknown> => {
      let pending = inflightByUrl.get(url);
      if (!pending) {
        pending = fetchJsonPayload(url, fetchFn, timeoutMs);
        inflightByUrl.set(url, pending);
      }
      return pending;
    };
    const settled = await Promise.allSettled(
      targets.map(async ({ id, source }) => ({
        id,
        version: await fetchSourceLatest(source, loadJson),
      })),
    );
    const fresh = new Map<KnownRuntimeId, string>();
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") {
        fresh.set(outcome.value.id, outcome.value.version);
      }
    }
    if (fresh.size === 0 && cached) {
      return {
        versions: cached.versions,
        fetchedAt: cached.fetchedAt,
      };
    }

    const fetchedAt = new Date(nowMs).toISOString();
    const versions: Record<string, string | null> = {};
    for (const id of KNOWN_RUNTIME_IDS) {
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind !== "none"
        ? (fresh.get(id) ?? cached?.versions[id] ?? null)
        : null;
    }
    if (fresh.size > 0 && opts.kv) {
      const ttlMs = targets.some(({ id }) => versions[id] === null)
        ? Math.min(freshTtlMs, PARTIAL_TTL_MS)
        : freshTtlMs;
      const nextEntry: StoredEntry = {
        versions,
        fetchedAt,
        expiresAt: nowMs + ttlMs,
      };
      if (state) {
        state.entry = nextEntry;
      }
      try {
        await opts.kv.put(
          RUNTIME_LATEST_VERSIONS_KV_KEY,
          JSON.stringify(nextEntry),
          { expirationTtl: opts.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS },
        );
      } catch {
        // Cache write errors never fail the read response.
      }
    }
    return { versions, fetchedAt };
  };

  if (cached && opts.waitUntil && state) {
    if (!state.inflight && nowMs >= state.cooldownUntilMs) {
      state.cooldownUntilMs = nowMs + SWR_COOLDOWN_MS;
      const job = refresh()
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          if (state.inflight === job) {
            state.inflight = null;
          }
        });
      state.inflight = job;
      opts.waitUntil(job);
    }
    return {
      versions: cached.versions,
      fetchedAt: cached.fetchedAt,
    };
  }
  return refresh();
}
