import {
  KNOWN_RUNTIME_IDS,
  RUNTIME_LATEST_VERSION_SOURCES,
  type KnownRuntimeId,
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
      versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm" && isValidVer(value) ? value : null;
    }
    return { versions, fetchedAt: parsed.fetchedAt, expiresAt: parsed.expiresAt };
  } catch {
    return null;
  }
}

async function fetchNpmLatest(pkg: string, fetchFn: typeof fetch, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const pkgPath = pkg.startsWith("@") && pkg.includes("/")
      ? `@${pkg.slice(1).split("/").map(encodeURIComponent).join("/")}`
      : encodeURIComponent(pkg);
    const res = await fetchFn(`https://registry.npmjs.org/${pkgPath}/latest`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`npm registry returned ${res.status}`);
    }
    const data = (await res.json()) as { version?: unknown };
    if (!isValidVer(data?.version)) {
      throw new Error("invalid npm latest version payload");
    }
    return data.version;
  } finally {
    clearTimeout(timer);
  }
}

export async function getRuntimeLatestVersions(
  opts: GetRuntimeLatestVersionsOptions = {},
): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (opts.now ?? Date.now)();
  const freshTtlMs = opts.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const timeoutMs = opts.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? fetch;

  let cached: StoredEntry | null = null;
  if (opts.kv) {
    try {
      cached = parseEntry(await opts.kv.get(RUNTIME_LATEST_VERSIONS_KV_KEY));
    } catch {
      cached = null;
    }
  }
  if (cached && nowMs < cached.expiresAt) {
    return { versions: cached.versions, fetchedAt: cached.fetchedAt };
  }

  const targets = KNOWN_RUNTIME_IDS.flatMap((id) => {
    const source = RUNTIME_LATEST_VERSION_SOURCES[id];
    return source.kind === "npm" ? [{ id, pkg: source.packageName }] : [];
  });
  const settled = await Promise.allSettled(
    targets.map(async ({ id, pkg }) => ({ id, version: await fetchNpmLatest(pkg, fetchFn, timeoutMs) })),
  );

  const fresh = new Map<KnownRuntimeId, string>();
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      fresh.set(outcome.value.id, outcome.value.version);
    }
  }
  if (fresh.size === 0 && cached) {
    return { versions: cached.versions, fetchedAt: cached.fetchedAt };
  }

  const fetchedAt = new Date(nowMs).toISOString();
  const versions: Record<string, string | null> = {};
  for (const id of KNOWN_RUNTIME_IDS) {
    versions[id] = RUNTIME_LATEST_VERSION_SOURCES[id].kind === "npm"
      ? (fresh.get(id) ?? cached?.versions[id] ?? null)
      : null;
  }

  if (fresh.size > 0 && opts.kv) {
    const hasMissing = targets.some(({ id }) => versions[id] === null);
    const ttlMs = hasMissing ? Math.min(freshTtlMs, PARTIAL_TTL_MS) : freshTtlMs;
    try {
      await opts.kv.put(
        RUNTIME_LATEST_VERSIONS_KV_KEY,
        JSON.stringify({ versions, fetchedAt, expiresAt: nowMs + ttlMs }),
        { expirationTtl: opts.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS },
      );
    } catch {
      // Cache write errors never fail the read response.
    }
  }

  return { versions, fetchedAt };
}
