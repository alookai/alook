import { readAgyQuota } from "./adapters/agy/quota.js";
import { readCursorQuota } from "./adapters/cursor/quota.js";
import { readSdkQuota } from "./internal/sdk-quota-reader.js";
import { scrubbedProbeEnv } from "./internal/probe.js";
import type { QuotaReadOptions } from "./internal/quota-reader.js";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { BuiltinBackendId, ProviderQuotaObservation, QuotaLimit } from "./contract.js";

export { readCodexQuota, type CodexQuotaReadOptions } from "./adapters/codex/quota.js";

const execFileAsync = promisify(execFile);

type ClaudeCredentials = {
  claudeAiOauth?: {
    accessToken?: unknown;
    subscriptionType?: unknown;
  };
};

type QuotaReaderOptions = QuotaReadOptions;

export function claudeKeychainServiceName(configDir?: string): string {
  const trimmed = configDir?.trim();
  if (!trimmed) return "Claude Code-credentials";
  const suffix = createHash("sha256").update(trimmed.normalize("NFC"), "utf8").digest("hex").slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

function parseCredentials(value: string): ClaudeCredentials | null {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? parsed as ClaudeCredentials : null;
  } catch {
    return null;
  }
}

async function claudeCredentials(options: QuotaReaderOptions): Promise<ClaudeCredentials | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const explicitConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || undefined;
  if (platform === "darwin") {
    const service = claudeKeychainServiceName(explicitConfigDir);
    try {
      const value = options.readKeychain
        ? await options.readKeychain(service)
        : (await execFileAsync("security", ["find-generic-password", "-s", service, "-w"], {
            env: scrubbedProbeEnv(),
            timeout: 3_000,
            maxBuffer: 256 * 1024,
          })).stdout;
      const parsed = parseCredentials(value.trim());
      if (parsed) return parsed;
    } catch { }
  }
  const root = explicitConfigDir || join(options.home ?? homedir(), ".claude");
  try {
    const value = options.readCredentialsFile
      ? await options.readCredentialsFile(join(root, ".credentials.json"))
      : await readFile(join(root, ".credentials.json"), "utf8");
    return parseCredentials(value);
  } catch {
    return null;
  }
}

function mappedPlanName(value: unknown): string | undefined {
  switch (value) {
    case "free": return "Free";
    case "pro": return "Pro";
    case "max": return "Max";
    case "team": return "Team";
    case "enterprise": return "Enterprise";
    default: return undefined;
  }
}

function resetIso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function claudeLimit(key: string, value: unknown): QuotaLimit | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.utilization !== "number" || !Number.isFinite(row.utilization) || row.utilization < 0 || row.utilization > 100) return null;
  const model = key.includes("sonnet")
    ? { kind: "reported" as const, id: "claude-sonnet" }
    : key.includes("opus")
      ? { kind: "reported" as const, id: "claude-opus" }
      : { kind: "not_applicable" as const };
  const window = key === "five_hour"
    ? { kind: "rolling" as const, durationSeconds: 18_000, displayName: "5 hour usage limit" }
    : { kind: "rolling" as const, durationSeconds: 604_800, displayName: "7 day usage limit" };
  const resetsAt = resetIso(row.resets_at ?? row.resetsAt);
  return {
    bucket: {
      limitId: key,
      product: { kind: "reported", id: "claude", displayName: "Claude" },
      model,
      window,
    },
    usedPercent: row.utilization,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function claudeScopeKey(options: QuotaReaderOptions): string {
  const env = options.env ?? process.env;
  const explicitConfigDir = env.CLAUDE_CONFIG_DIR?.trim();
  const dirPart = explicitConfigDir ? resolve(explicitConfigDir) : "default";
  return options.accountKey ? `${options.accountKey}\0${dirPart}` : dirPart;
}

function createClaudeQuotaReader(): (options: QuotaReaderOptions) => Promise<ProviderQuotaObservation | null> {
  const sourcesByScope = new Map<string, { token: string; epoch: string }>();

  return async function readClaudeQuota(options: QuotaReaderOptions): Promise<ProviderQuotaObservation | null> {
    const env = options.env ?? process.env;
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_BASE_URL) return null;
    const credentials = await claudeCredentials(options);
    const token = credentials?.claudeAiOauth?.accessToken;
    if (typeof token !== "string" || token.length === 0) return null;

    const scopeKey = claudeScopeKey(options);
    let source = sourcesByScope.get(scopeKey);
    if (!source || source.token !== token) {
      source = { token, epoch: randomBytes(16).toString("base64url") };
      sourcesByScope.set(scopeKey, source);
    }
    const sourceEpoch = source.epoch;

    let response: Response;
    try {
      response = await (options.fetchUsage ?? fetch)("https://api.anthropic.com/api/oauth/usage", {
        headers: {
          authorization: `Bearer ${token}`,
          "anthropic-beta": "oauth-2025-04-20",
        },
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      return { status: "error", sourceEpoch, code: "network", retryable: true };
    }
    if (response.status === 401 || response.status === 403) {
      return { status: "error", sourceEpoch, code: "unauthorized", retryable: false };
    }
    if (!response.ok) {
      return { status: "error", sourceEpoch, code: "provider_error", retryable: response.status === 429 || response.status >= 500 };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return { status: "error", sourceEpoch, code: "invalid_response", retryable: true };
    }
    if (!body || typeof body !== "object") {
      return { status: "error", sourceEpoch, code: "invalid_response", retryable: true };
    }
    const record = body as Record<string, unknown>;
    const limits = ["five_hour", "seven_day", "seven_day_sonnet", "seven_day_opus"]
      .map((key) => claudeLimit(key, record[key]))
      .filter((limit): limit is QuotaLimit => limit !== null);
    if (limits.length === 0) {
      return { status: "error", sourceEpoch, code: "invalid_response", retryable: true };
    }
    const planName = mappedPlanName(credentials?.claudeAiOauth?.subscriptionType);
    return {
      status: "available",
      sourceEpoch,
      ...(planName ? { planName } : {}),
      freshForSeconds: 300,
      limits,
    };
  };
}

type QuotaReaderMap = Partial<Record<BuiltinBackendId, (options: QuotaReadOptions) => Promise<ProviderQuotaObservation | null>>>;

function createDefaultQuotaReaders(): QuotaReaderMap {
  return {
    claude: createClaudeQuotaReader(),
    cursor: (options) => readCursorQuota(options),
    "cursor-sdk": (options) => readCursorQuota(options, "cursor-sdk"),
    copilot: (options) => readSdkQuota("copilot", options),
    qoder: (options) => readSdkQuota("qoder", options),
    agy: readAgyQuota,
  };
}

const BUILTIN_POLLING_BACKENDS = new Set<string>(["claude", "cursor", "cursor-sdk", "copilot", "qoder", "agy"]);

const DEFAULT_QUOTA_CACHE_TTL_MS = 30_000;
const AGY_QUOTA_SUCCESS_CACHE_TTL_MS = 240_000;
const AGY_QUOTA_FAILURE_CACHE_TTL_MS = 20_000;
export const UNAUTHORIZED_QUOTA_BACKOFF_MS = [30 * 60_000, 60 * 60_000, 120 * 60_000] as const;

export function supportsBuiltinQuotaPolling(backend: string | undefined): backend is "claude" | "cursor" | "cursor-sdk" | "copilot" | "qoder" | "agy" {
  return backend !== undefined && BUILTIN_POLLING_BACKENDS.has(backend);
}

function isUnauthorizedObservation(observation: ProviderQuotaObservation | null): boolean {
  return observation?.status === "error" && observation.code === "unauthorized";
}

function unauthorizedBackoffMs(consecutiveFailures: number): number {
  const index = Math.min(Math.max(consecutiveFailures - 1, 0), UNAUTHORIZED_QUOTA_BACKOFF_MS.length - 1);
  return UNAUTHORIZED_QUOTA_BACKOFF_MS[index]!;
}

function quotaCacheTtlMs(
  backend: BuiltinBackendId,
  observation: ProviderQuotaObservation | null,
  consecutiveUnauthorized: number,
): number {
  if (isUnauthorizedObservation(observation)) {
    return unauthorizedBackoffMs(consecutiveUnauthorized);
  }
  if (backend !== "agy") return DEFAULT_QUOTA_CACHE_TTL_MS;
  return observation?.status === "available" ? AGY_QUOTA_SUCCESS_CACHE_TTL_MS : AGY_QUOTA_FAILURE_CACHE_TTL_MS;
}

export type BuiltinProviderQuotaReader = ((
  backend: BuiltinBackendId,
  options?: QuotaReaderOptions,
) => Promise<ProviderQuotaObservation | null>) & {
  clearAuthBackoff: (backend?: BuiltinBackendId, accountKey?: string) => void;
};

type CachedQuotaRead = {
  read: Promise<ProviderQuotaObservation | null>;
  expiresAt: number;
  readAt: number;
  unauthorized: boolean;
};

function cacheKeyFor(backend: BuiltinBackendId, accountKey?: string): string {
  return accountKey ? `${backend}\0${accountKey}` : backend;
}

function hasCustomQuotaTestHooks(options?: QuotaReaderOptions): boolean {
  return Boolean(
    options && (
      options.readCredentialsFile
      || options.readKeychain
      || options.fetchUsage
      || options.command
      || options.platform
      || options.home
    ),
  );
}

export function createBuiltinProviderQuotaReader(readers: QuotaReaderMap = createDefaultQuotaReaders()): BuiltinProviderQuotaReader {
  const quotaReads = new Map<string, CachedQuotaRead>();
  const unauthorizedFailures = new Map<string, number>();
  const authResetGeneration = new Map<string, number>();

  const readProviderQuota = async function readProviderQuota(
    backend: BuiltinBackendId,
    options?: QuotaReaderOptions,
  ): Promise<ProviderQuotaObservation | null> {
    if (!Object.hasOwn(readers, backend)) return null;
    const reader = readers[backend];
    if (!reader) return null;
    if (hasCustomQuotaTestHooks(options)) return reader(options!);
    const key = cacheKeyFor(backend, options?.accountKey);
    const previous = quotaReads.get(key);
    if (previous && previous.expiresAt > Date.now()) {
      const observation = await previous.read;
      return observation?.status === "available"
        ? { ...observation, freshForSeconds: Math.max(1, observation.freshForSeconds - Math.floor((Date.now() - previous.readAt) / 1_000)) }
        : observation;
    }
    const startedGen = authResetGeneration.get(key) ?? 0;
    const current: CachedQuotaRead = {
      read: Promise.resolve(null),
      expiresAt: Number.POSITIVE_INFINITY,
      readAt: 0,
      unauthorized: false,
    };
    current.read = reader(options ?? {}).then(
      (observation) => {
        current.readAt = Date.now();
        if (isUnauthorizedObservation(observation)) {
          if ((authResetGeneration.get(key) ?? 0) !== startedGen) {
            if (quotaReads.get(key) === current) quotaReads.delete(key);
            return observation;
          }
          const failures = (unauthorizedFailures.get(key) ?? 0) + 1;
          unauthorizedFailures.set(key, failures);
          current.unauthorized = true;
          current.expiresAt = current.readAt + quotaCacheTtlMs(backend, observation, failures);
        } else {
          unauthorizedFailures.delete(key);
          current.unauthorized = false;
          current.expiresAt = current.readAt + quotaCacheTtlMs(backend, observation, 0);
        }
        return observation;
      },
      (error) => {
        unauthorizedFailures.delete(key);
        current.readAt = Date.now();
        current.unauthorized = false;
        current.expiresAt = current.readAt + quotaCacheTtlMs(backend, null, 0);
        throw error;
      },
    );
    quotaReads.set(key, current);
    return current.read;
  } as BuiltinProviderQuotaReader;

  readProviderQuota.clearAuthBackoff = (backend?: BuiltinBackendId, accountKey?: string) => {
    if (backend !== undefined) {
      const prefix = accountKey !== undefined ? cacheKeyFor(backend, accountKey) : null;
      const keysToClear = prefix !== null
        ? [prefix]
        : [...new Set([
            cacheKeyFor(backend),
            ...[...unauthorizedFailures.keys(), ...quotaReads.keys()].filter((k) => k === backend || k.startsWith(`${backend}\0`)),
          ])];
      for (const key of keysToClear) {
        authResetGeneration.set(key, (authResetGeneration.get(key) ?? 0) + 1);
        unauthorizedFailures.delete(key);
        if (quotaReads.get(key)?.unauthorized) {
          quotaReads.delete(key);
        }
      }
      return;
    }
    for (const key of new Set([...unauthorizedFailures.keys(), ...quotaReads.keys()])) {
      authResetGeneration.set(key, (authResetGeneration.get(key) ?? 0) + 1);
    }
    unauthorizedFailures.clear();
    for (const [key, entry] of quotaReads) {
      if (entry.unauthorized) quotaReads.delete(key);
    }
  };

  return readProviderQuota;
}

export const readBuiltinProviderQuota = createBuiltinProviderQuotaReader();
