import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ProviderQuotaObservation, QuotaLimit } from "../../contract.js";
import {
  DiscoveryProcessError,
  runBoundedDiscoveryProcess,
  type DiscoveryProcessDependencies,
} from "../../internal/discovery-process.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import {
  quotaDate,
  quotaLabel,
  quotaObservation,
  quotaSource,
  type QuotaReadOptions,
} from "../../internal/quota-reader.js";
import { asRecord, readEnvCaseInsensitive } from "../../internal/utils.js";
import { scrubbedProbeEnv, type ProbeDeps } from "../../internal/probe.js";
import { agyAppDataDir } from "./execution.js";
import { agySpawnSpec } from "./probe.js";

const API_KEY_ENV_PATTERN = /^(?:GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL)$/i;
const MAX_QUOTA_LIMITS = 8;
const PLACEHOLDER_EPOCH = "A".repeat(22);

const agyReadSeqByScope = new Map<string, number>();

type KnownAgyBucketMeta = {
  readonly order: number;
  readonly defaultGroup: string;
  readonly defaultWindowId: string;
  readonly defaultDisplayName: string;
};

const KNOWN_AGY_BUCKETS: Readonly<Record<string, KnownAgyBucketMeta>> = {
  "gemini-5h": {
    order: 0,
    defaultGroup: "Gemini Models",
    defaultWindowId: "5h",
    defaultDisplayName: "Five Hour Limit Remaining",
  },
  "gemini-weekly": {
    order: 1,
    defaultGroup: "Gemini Models",
    defaultWindowId: "weekly",
    defaultDisplayName: "Weekly Limit Remaining",
  },
  "gemini-argon-wtu-weekly": {
    order: 2,
    defaultGroup: "Gemini Models",
    defaultWindowId: "weekly",
    defaultDisplayName: "Argon Weekly Limit Remaining",
  },
  "3p-5h": {
    order: 3,
    defaultGroup: "Claude and GPT models",
    defaultWindowId: "5h",
    defaultDisplayName: "Five Hour Limit Remaining",
  },
  "3p-weekly": {
    order: 4,
    defaultGroup: "Claude and GPT models",
    defaultWindowId: "weekly",
    defaultDisplayName: "Weekly Limit Remaining",
  },
};

function classifyAgyQuotaError(
  message: string,
  sourceEpoch: string,
  structured: boolean,
): ProviderQuotaObservation | null {
  const text = message.trim();
  if (!text) return null;
  if (/(?:not authenticated|not (?:currently )?signed[ -]?in|please sign[ -]?in|authentication (?:required|failed)|sign[ -]?in (?:required|to view|again)|re-?authenticate|unauthenticated|unauthorized|invalid credentials|invalid_grant|token expired|permission denied|\b401\b|\b403\b)/i.test(text)) {
    return { status: "error", sourceEpoch, code: "unauthorized", retryable: false };
  }
  if (/(?:unknown (?:command|subcommand)|unrecognized (?:command|subcommand)|flag provided but not defined)/i.test(text)) {
    return { status: "error", sourceEpoch, code: "unavailable", retryable: false };
  }
  if (/(?:eligibility check failed|not eligible|not (?:currently )?available in your (?:location|region|country)|unsupported (?:location|region|country))/i.test(text)) {
    return { status: "error", sourceEpoch, code: "provider_error", retryable: false };
  }
  if (/(?:econnrefused|econnreset|etimedout|enotfound|ehostunreach|network error|fetch failed|dial tcp|socket hang up|connection refused|connection reset|proxyconnect|timed out|\bdns\b|\btls\b|\bssl\b)/i.test(text)) {
    return { status: "error", sourceEpoch, code: "network", retryable: true };
  }
  if (/(?:rate[ -]?limit|too many requests|quota exceeded|\b429\b|\b50[0234]\b|internal server error|service unavailable|bad gateway|temporarily unavailable|resource exhausted|upstream)/i.test(text)) {
    return { status: "error", sourceEpoch, code: "provider_error", retryable: true };
  }
  return structured
    ? { status: "error", sourceEpoch, code: "provider_error", retryable: true }
    : null;
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function agyResetDate(value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined || value === null || value === "") return { ok: true };
  const iso = quotaDate(value);
  if (!iso) return { ok: false };
  if (Date.parse(iso) <= 0) return { ok: true };
  return { ok: true, value: iso };
}

function agyBucketIdentity(limit: QuotaLimit): string {
  const modelKey = limit.bucket.model.kind === "reported"
    ? `reported:${limit.bucket.model.id}`
    : limit.bucket.model.kind;
  const windowId = limit.bucket.window.kind === "provider_defined" ? limit.bucket.window.id : "";
  return `${modelKey}\u0000${windowId}\u0000${limit.bucket.limitId}`;
}

export function parseAgyQuota(value: unknown, sourceEpoch: string): ProviderQuotaObservation {
  const result = asRecord(value);
  if (result?.status === "ERROR" && typeof result.error === "string" && result.error.trim()) {
    return classifyAgyQuotaError(result.error, sourceEpoch, true)
      ?? { status: "error", sourceEpoch, code: "provider_error", retryable: true };
  }
  const invalid = (): ProviderQuotaObservation => ({
    status: "error",
    sourceEpoch,
    code: "invalid_response",
    retryable: true,
  });
  const command = asRecord(result?.command);
  const data = asRecord(command?.data);
  const groups = data?.groups;
  const usage = asRecord(result?.usage);
  if (
    result?.status !== "SUCCESS"
    || (command?.name !== undefined && command.name !== "usage")
    || (result.num_turns !== undefined && result.num_turns !== 0)
    || (typeof result.conversation_id === "string" && result.conversation_id.length > 0)
    || (result.conversation_id !== undefined && typeof result.conversation_id !== "string")
    || (result.usage !== undefined && (!usage || Object.values(usage).some((metric) => metric !== 0)))
    || !Array.isArray(groups)
  ) {
    return invalid();
  }

  const collected: Array<{ order: number; index: number; limit: QuotaLimit }> = [];
  const seen = new Set<string>();
  let index = 0;

  for (const groupEntry of groups) {
    const group = asRecord(groupEntry);
    const buckets = group?.buckets;
    if (buckets === undefined) continue;
    if (!Array.isArray(buckets)) return invalid();
    const reportedGroup = quotaLabel(group?.name);

    for (const item of buckets) {
      const row = asRecord(item);
      const id = quotaLabel(row?.id);
      if (!id || !Object.hasOwn(KNOWN_AGY_BUCKETS, id)) continue;
      const known = KNOWN_AGY_BUCKETS[id]!;
      const fraction = row?.remaining_fraction;
      if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
        continue;
      }
      const windowId = quotaLabel(row?.window) ?? known.defaultWindowId;
      const displayName = quotaLabel(row?.name) ?? known.defaultDisplayName;
      const reset = agyResetDate(row?.reset_time);
      if (!reset.ok) continue;

      const modelLabel = reportedGroup ?? known.defaultGroup;
      const limit: QuotaLimit = {
        bucket: {
          limitId: id,
          product: { kind: "reported", id: "antigravity", displayName: "Antigravity" },
          model: { kind: "reported", id: modelLabel },
          window: { kind: "provider_defined", id: windowId, displayName },
        },
        usedPercent: Math.min(100, Math.max(0, (1 - fraction) * 100)),
        ...(reset.value ? { resetsAt: reset.value } : {}),
      };

      const identity = agyBucketIdentity(limit);
      if (seen.has(identity)) return invalid();
      seen.add(identity);
      collected.push({ order: known.order, index: index++, limit });
    }
  }

  if (collected.length === 0 || collected.length > MAX_QUOTA_LIMITS) return invalid();
  collected.sort((a, b) => (a.order !== b.order ? a.order - b.order : a.index - b.index));
  return quotaObservation(sourceEpoch, undefined, collected.map((entry) => entry.limit));
}

function agyGeminiRoot(env: NodeJS.ProcessEnv, home: string, cwd: string): string {
  const rawGeminiHome = readEnvCaseInsensitive(env, "GEMINI_HOME")
    || readEnvCaseInsensitive(env, "AGY_GEMINI_DIR")
    || readEnvCaseInsensitive(env, "GEMINI_DIR");
  return rawGeminiHome
    ? resolve(cwd, rawGeminiHome.replace(/^~(?=[/\\]|$)/, home))
    : join(home, ".gemini");
}

async function isAgyGatewayEnabled(
  geminiRoot: string,
  options: QuotaReadOptions & DiscoveryProcessDependencies,
): Promise<boolean> {
  const configPath = join(geminiRoot, "config", "config.json");
  const read = options.readCredentialsFile ?? ((path: string) => readFile(path, "utf8"));
  try {
    const raw = await read(configPath);
    const parsed = tryParseJson(raw);
    if (!parsed.ok) return false;
    return asRecord(asRecord(parsed.value)?.gateway)?.enabled === true;
  } catch {
    return false;
  }
}

function buildAgyQuotaEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next = scrubbedProbeEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" }, env);
  for (const key of Object.keys(next)) if (API_KEY_ENV_PATTERN.test(key)) delete next[key];
  return next;
}

function agyScopeKey(geminiRoot: string, appDataDir: string, accountKey?: string): string {
  const slot = `${geminiRoot}\0${appDataDir}`;
  return accountKey ? `${accountKey}\0${slot}` : slot;
}

function finalizeAgyObservation(
  scopeKey: string,
  seq: number,
  geminiRoot: string,
  appDataDir: string,
  state: "official" | "unauthorized" | "gateway",
  build: (epoch: string) => ProviderQuotaObservation,
): ProviderQuotaObservation | null {
  if (seq !== agyReadSeqByScope.get(scopeKey)) return null;
  const source = quotaSource(`agy:${scopeKey}`, `${geminiRoot}\0${appDataDir}\0${state}`);
  return source.finish(build(source.epoch));
}

function finalizeClassifiedObservation(
  scopeKey: string,
  seq: number,
  geminiRoot: string,
  appDataDir: string,
  observation: ProviderQuotaObservation,
): ProviderQuotaObservation | null {
  const state = observation.status === "error" && observation.code === "unauthorized"
    ? "unauthorized"
    : "official";
  return finalizeAgyObservation(scopeKey, seq, geminiRoot, appDataDir, state, (epoch) => ({
    ...observation,
    sourceEpoch: epoch,
  }));
}

export async function readAgyQuota(
  options: QuotaReadOptions & DiscoveryProcessDependencies & { probeDeps?: ProbeDeps } = {},
): Promise<ProviderQuotaObservation | null> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const cwd = options.cwd ?? process.cwd();
  const geminiRoot = agyGeminiRoot(env, home, cwd);
  const rawAppDataDir = readEnvCaseInsensitive(env, "AGY_APP_DATA_DIR");
  const appDataDir = agyAppDataDir(env);
  const scopeKey = agyScopeKey(geminiRoot, appDataDir, options.accountKey);
  const seq = (agyReadSeqByScope.get(scopeKey) ?? 0) + 1;
  agyReadSeqByScope.set(scopeKey, seq);

  if (await isAgyGatewayEnabled(geminiRoot, options)) {
    return finalizeAgyObservation(scopeKey, seq, geminiRoot, appDataDir, "gateway", (epoch) => ({
      status: "error",
      sourceEpoch: epoch,
      code: "unavailable",
      retryable: false,
    }));
  }

  const spec = agySpawnSpec(options.command, { ...options.probeDeps, homeDir: home }, options.platform);
  const hasExplicitGemini = Boolean(
    readEnvCaseInsensitive(env, "GEMINI_HOME")
    || readEnvCaseInsensitive(env, "AGY_GEMINI_DIR")
    || readEnvCaseInsensitive(env, "GEMINI_DIR"),
  );
  const isolatedGeminiArgs = hasExplicitGemini || rawAppDataDir
    ? ["--gemini_dir", geminiRoot, "--app_data_dir", appDataDir]
    : [];

  try {
    // Use the dedicated non-interactive `agy usage --json` subcommand rather than
    // `--print /usage`: `--print` falls back to browser OAuth login when stored
    // credentials are missing or cannot be refreshed (e.g. locked macOS Keychain).
    const child = (options.spawn ?? spawnAgentProcess)(
      spec.command,
      [...spec.args, ...isolatedGeminiArgs, "usage", "--json"],
      {
        cwd,
        env: buildAgyQuotaEnv(env),
        shell: spec.shell,
        stdin: "ignore",
      },
    );
    let stdout = "";
    let stderr = "";
    const result = await runBoundedDiscoveryProcess<{ exitCode: number | null; stdout: string; stderr: string }>({
      process: child,
      label: "AGY quota",
      timeoutMs: options.timeoutMs ?? 30_000,
      outputMaxBytes: options.outputMaxBytes ?? 1024 * 1024,
      stderr: "count",
      cleanupGraceMs: 100,
      cleanup: options.cleanup,
      exitEvent: "close",
      onStdout: (text) => { stdout += text; },
      onStderr: (text) => { stderr += text; },
      onExit: (code, _signal, control) => {
        control.flushStdout();
        control.flushStderr();
        control.finish({ exitCode: code, stdout, stderr });
      },
    });

    const parsed = tryParseJson(result.stdout);
    if (parsed.ok) {
      const record = asRecord(parsed.value);
      if (result.exitCode === 0) {
        return finalizeClassifiedObservation(
          scopeKey,
          seq,
          geminiRoot,
          appDataDir,
          parseAgyQuota(parsed.value, PLACEHOLDER_EPOCH),
        );
      }
      if (record?.status === "ERROR" && typeof record.error === "string" && record.error.trim()) {
        return finalizeClassifiedObservation(
          scopeKey,
          seq,
          geminiRoot,
          appDataDir,
          parseAgyQuota(parsed.value, PLACEHOLDER_EPOCH),
        );
      }
    }
    if (result.exitCode === 0) {
      return finalizeAgyObservation(scopeKey, seq, geminiRoot, appDataDir, "official", (epoch) => ({
        status: "error",
        sourceEpoch: epoch,
        code: "invalid_response",
        retryable: true,
      }));
    }
    const classified = classifyAgyQuotaError(result.stderr, PLACEHOLDER_EPOCH, false)
      ?? classifyAgyQuotaError(result.stdout, PLACEHOLDER_EPOCH, false);
    return finalizeClassifiedObservation(
      scopeKey,
      seq,
      geminiRoot,
      appDataDir,
      classified ?? { status: "error", sourceEpoch: PLACEHOLDER_EPOCH, code: "unavailable", retryable: true },
    );
  } catch (error) {
    const code = error instanceof DiscoveryProcessError && error.code === "output_limit"
      ? "invalid_response"
      : "unavailable";
    return finalizeAgyObservation(scopeKey, seq, geminiRoot, appDataDir, "official", (epoch) => ({
      status: "error",
      sourceEpoch: epoch,
      code,
      retryable: true,
    }));
  }
}
