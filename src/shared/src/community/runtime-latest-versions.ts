import { KNOWN_RUNTIME_IDS, RUNTIME_LATEST_VERSION_SOURCES, type KnownRuntimeId, type RuntimeLatestVersionsResponse } from "../contracts/runtime-update-contract";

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
}

type StoredEntry = { versions: Record<string, string | null>; fetchedAt: string; expiresAt: number };
const isValidVersion = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64 && /\d+\.\d+/.test(v);

function parseStoredEntry(raw: string | null): StoredEntry | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<StoredEntry>;
    if (!p || typeof p.fetchedAt !== "string" || typeof p.expiresAt !== "number" || !Number.isFinite(p.expiresAt) || !p.versions || typeof p.versions !== "object" || Array.isArray(p.versions)) return null;
    const versions: Record<string, string | null> = {};
    for (const id of KNOWN_RUNTIME_IDS) {
      const val = (p.versions as Record<string, unknown>)[id];
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm" && isValidVersion(val) ? val : null;
    }
    return { versions, fetchedAt: p.fetchedAt, expiresAt: p.expiresAt };
  } catch {
    return null;
  }
}

async function fetchNpmLatest(pkg: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const pkgPath = pkg.startsWith("@") && pkg.includes("/") ? `@${pkg.slice(1).split("/").map(encodeURIComponent).join("/")}` : encodeURIComponent(pkg);
    const res = await fetchFn(`https://registry.npmjs.org/${pkgPath}/latest`, { method: "GET", headers: { Accept: "application/json" }, signal: controller.signal });
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new Error(`npm ${res.status}`); }
    const data = (await res.json()) as { version?: unknown };
    if (!isValidVersion(data?.version)) throw new Error("invalid npm version");
    return data.version;
  } finally {
    clearTimeout(timer);
  }
}

export async function getRuntimeLatestVersions(options: GetRuntimeLatestVersionsOptions = {}): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (options.now ?? Date.now)();
  const freshTtlMs = options.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const kvTtlSeconds = options.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS;
  const timeoutMs = options.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  let cached: StoredEntry | null = null;
  try { cached = options.kv ? parseStoredEntry(await options.kv.get(RUNTIME_LATEST_VERSIONS_KV_KEY)) : null; } catch { cached = null; }
  if (cached && nowMs < cached.expiresAt) return { versions: cached.versions, fetchedAt: cached.fetchedAt };

  const npmTargets = KNOWN_RUNTIME_IDS.flatMap((id) => {
    const src = RUNTIME_LATEST_VERSION_SOURCES[id];
    return src.kind === "npm" ? [{ id, pkg: src.packageName }] : [];
  });
  const settled = await Promise.allSettled(npmTargets.map(async ({ id, pkg }) => ({ id, version: await fetchNpmLatest(pkg, fetchFn, timeoutMs) })));
  const fresh = new Map<KnownRuntimeId, string>();
  for (const r of settled) if (r.status === "fulfilled") fresh.set(r.value.id, r.value.version);
  if (fresh.size === 0 && cached) return { versions: cached.versions, fetchedAt: cached.fetchedAt };

  const fetchedAt = new Date(nowMs).toISOString();
  const versions: Record<string, string | null> = {};
  for (const id of KNOWN_RUNTIME_IDS) {
    versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm" ? (fresh.get(id) ?? cached?.versions[id] ?? null) : null;
  }
  if (fresh.size > 0 && options.kv) {
    const ttlMs = npmTargets.some(({ id }) => versions[id] === null) ? Math.min(freshTtlMs, PARTIAL_TTL_MS) : freshTtlMs;
    try { await options.kv.put(RUNTIME_LATEST_VERSIONS_KV_KEY, JSON.stringify({ versions, fetchedAt, expiresAt: nowMs + ttlMs }), { expirationTtl: kvTtlSeconds }); } catch { /* ignore */ }
  }
  return { versions, fetchedAt };
}
