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

export interface RuntimeVersionKvCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
}

interface StoredLatestVersionsEntry {
  versions: Record<string, string | null>;
  fetchedAt: string;
  expiresAt: number;
}

export interface GetRuntimeLatestVersionsOptions {
  readonly kv?: RuntimeVersionKvCache;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly freshTtlMs?: number;
  readonly kvTtlSeconds?: number;
}

function isValidVersionString(value: unknown): value is string {
  return (
    typeof value === "string"
    && value.length > 0
    && value.length <= 64
    && /\d+\.\d+/.test(value)
  );
}

function parseStoredEntry(raw: string | null): StoredLatestVersionsEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLatestVersionsEntry>;
    if (
      !parsed
      || typeof parsed !== "object"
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
      const val = (parsed.versions as Record<string, unknown>)[id];
      if (RUNTIME_LATEST_VERSION_SOURCES[id].kind === "none") {
        versions[id] = null;
      } else {
        versions[id] = isValidVersionString(val) ? val : null;
      }
    }
    return {
      versions,
      fetchedAt: parsed.fetchedAt,
      expiresAt: parsed.expiresAt,
    };
  } catch {
    return null;
  }
}

function formatNpmRegistryPackagePath(packageName: string): string {
  if (packageName.startsWith("@")) {
    const slash = packageName.indexOf("/");
    if (slash > 1 && slash < packageName.length - 1) {
      const scope = packageName.slice(1, slash);
      const name = packageName.slice(slash + 1);
      return `@${encodeURIComponent(scope)}/${encodeURIComponent(name)}`;
    }
  }
  return encodeURIComponent(packageName);
}

const RUNTIME_LATEST_VERSIONS_PARTIAL_TTL_MS = 60 * 1000;

async function fetchNpmLatestVersion(
  packageName: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const pkgPath = formatNpmRegistryPackagePath(packageName);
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
    if (!isValidVersionString(data?.version)) {
      throw new Error("invalid npm latest version payload");
    }
    return data.version;
  } finally {
    clearTimeout(timer);
  }
}

export async function getRuntimeLatestVersions(
  options: GetRuntimeLatestVersionsOptions = {},
): Promise<RuntimeLatestVersionsResponse> {
  const nowMs = (options.now ?? Date.now)();
  const freshTtlMs = options.freshTtlMs ?? RUNTIME_LATEST_VERSIONS_FRESH_TTL_MS;
  const kvTtlSeconds = options.kvTtlSeconds ?? RUNTIME_LATEST_VERSIONS_KV_TTL_SECONDS;
  const timeoutMs = options.timeoutMs ?? RUNTIME_LATEST_VERSIONS_FETCH_TIMEOUT_MS;
  const fetchFn = options.fetchFn ?? fetch;

  let cached: StoredLatestVersionsEntry | null = null;
  if (options.kv) {
    try {
      cached = parseStoredEntry(await options.kv.get(RUNTIME_LATEST_VERSIONS_KV_KEY));
    } catch {
      cached = null;
    }
  }

  if (cached && nowMs < cached.expiresAt) {
    return {
      versions: cached.versions,
      fetchedAt: cached.fetchedAt,
    };
  }

  const npmTargets: Array<{ runtimeId: KnownRuntimeId; packageName: string }> = [];
  for (const runtimeId of KNOWN_RUNTIME_IDS) {
    const source = RUNTIME_LATEST_VERSION_SOURCES[runtimeId];
    if (source.kind === "npm") {
      npmTargets.push({ runtimeId, packageName: source.packageName });
    }
  }

  const settled = await Promise.allSettled(
    npmTargets.map(async ({ runtimeId, packageName }) => ({
      runtimeId,
      version: await fetchNpmLatestVersion(packageName, fetchFn, timeoutMs),
    })),
  );

  let succeededCount = 0;
  const freshById = new Map<KnownRuntimeId, string>();
  for (const outcome of settled) {
    if (outcome.status === "fulfilled") {
      succeededCount += 1;
      freshById.set(outcome.value.runtimeId, outcome.value.version);
    }
  }

  if (succeededCount === 0 && cached) {
    return {
      versions: cached.versions,
      fetchedAt: cached.fetchedAt,
    };
  }

  const fetchedAt = new Date(nowMs).toISOString();
  const versions: Record<string, string | null> = {};
  for (const runtimeId of KNOWN_RUNTIME_IDS) {
    const source = RUNTIME_LATEST_VERSION_SOURCES[runtimeId];
    if (source.kind === "none") {
      versions[runtimeId] = null;
      continue;
    }
    versions[runtimeId] = freshById.get(runtimeId) ?? cached?.versions[runtimeId] ?? null;
  }

  if (succeededCount > 0 && options.kv) {
    const hasMissingNpmVersion = npmTargets.some(({ runtimeId }) => versions[runtimeId] === null);
    const effectiveTtlMs = hasMissingNpmVersion
      ? Math.min(freshTtlMs, RUNTIME_LATEST_VERSIONS_PARTIAL_TTL_MS)
      : freshTtlMs;
    const nextEntry: StoredLatestVersionsEntry = {
      versions,
      fetchedAt,
      expiresAt: nowMs + effectiveTtlMs,
    };
    try {
      await options.kv.put(RUNTIME_LATEST_VERSIONS_KV_KEY, JSON.stringify(nextEntry), {
        expirationTtl: kvTtlSeconds,
      });
    } catch {
      // Cache write errors never fail the read response.
    }
  }

  return { versions, fetchedAt };
}
