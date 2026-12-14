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
  readonly kv?: RuntimeVersionKvCache; readonly fetchFn?: typeof fetch; readonly now?: () => number;
  readonly timeoutMs?: number; readonly freshTtlMs?: number; readonly kvTtlSeconds?: number;
}
type StoredEntry = { versions: Record<string, string | null>; fetchedAt: string; expiresAt: number };
const isValidVer = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64 && /\d+\.\d+/.test(v);

function parseEntry(raw: string | null): StoredEntry | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as Partial<StoredEntry>;
    if (!p || typeof p.fetchedAt !== "string" || typeof p.expiresAt !== "number" || !Number.isFinite(p.expiresAt) || !p.versions || typeof p.versions !== "object" || Array.isArray(p.versions)) return null;
    const versions: Record<string, string | null> = {};
    for (const id of KNOWN_RUNTIME_IDS) {
      const v = (p.versions as Record<string, unknown>)[id];
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm" && isValidVer(v) ? v : null;
    }
    return { versions, fetchedAt: p.fetchedAt, expiresAt: p.expiresAt };
  } catch { return null; }
}

async function fetchNpm(pkg: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string> {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const p = pkg.startsWith("@") && pkg.includes("/") ? `@${pkg.slice(1).split("/").map(encodeURIComponent).join("/")}` : encodeURIComponent(pkg);
    const res = await fetchFn(`https://registry.npmjs.org/${p}/latest`, { method: "GET", headers: { Accept: "application/json" }, signal: ac.signal });
    if (!res.ok) { await res.body?.cancel().catch(() => undefined); throw new Error(`npm ${res.status}`); }
    const data = (await res.json()) as { version?: unknown };
    if (!isValidVer(data?.version)) throw new Error("invalid npm version");
    return data.version;
  } finally { clearTimeout(t); }
}

export async function getRuntimeLatestVersions(opts: GetRuntimeLatestVersionsOptions = {}): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (opts.now ?? Date.now)();
  const freshTtlMs = opts.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const fetchFn = opts.fetchFn ?? fetch;
  let cached: StoredEntry | null = null;
  try { cached = opts.kv ? parseEntry(await opts.kv.get(RUNTIME_LATEST_VERSIONS_KV_KEY)) : null; } catch { cached = null; }
  if (cached && nowMs < cached.expiresAt) return { versions: cached.versions, fetchedAt: cached.fetchedAt };

  const targets = KNOWN_RUNTIME_IDS.flatMap((id) => { const s = RUNTIME_LATEST_VERSION_SOURCES[id]; return s.kind === "npm" ? [{ id, pkg: s.packageName }] : []; });
  const fresh = new Map<KnownRuntimeId, string>();
  for (const r of await Promise.allSettled(targets.map(async ({ id, pkg }) => ({ id, v: await fetchNpm(pkg, fetchFn, opts.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS) })))) {
    if (r.status === "fulfilled") fresh.set(r.value.id, r.value.v);
  }
  if (fresh.size === 0 && cached) return { versions: cached.versions, fetchedAt: cached.fetchedAt };

  const fetchedAt = new Date(nowMs).toISOString();
  const versions: Record<string, string | null> = {};
  for (const id of KNOWN_RUNTIME_IDS) versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm" ? (fresh.get(id) ?? cached?.versions[id] ?? null) : null;
  if (fresh.size > 0 && opts.kv) {
    const ttlMs = targets.some(({ id }) => versions[id] === null) ? Math.min(freshTtlMs, PARTIAL_TTL_MS) : freshTtlMs;
    try { await opts.kv.put(RUNTIME_LATEST_VERSIONS_KV_KEY, JSON.stringify({ versions, fetchedAt, expiresAt: nowMs + ttlMs }), { expirationTtl: opts.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS }); } catch { /* ignore */ }
  }
  return { versions, fetchedAt };
}
